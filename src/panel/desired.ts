// loge.yaml as the panel edits it: whole sections at a time; a draft in state.json until the file would be valid.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { type Config, parseConfig, saveConfig, timeZoneProblem } from "../config.ts";
import { VPN_LOGIN } from "../ctx.ts";
import { writeDurable } from "../fsutil.ts";
import type { Store } from "../secrets.ts";
import { type VpnLoginIn, vpnLoginProblem, vpnProvider } from "../vpnProviders.ts";

/** Sections the panel may change; `admin` and `version` only through setup. */
export const SECTIONS = [
  "storage",
  "access",
  "hardware",
  "content",
  "mode",
  "plugins",
  "presets",
  "sources",
  "timezone",
  "locale",
  "adopt",
  "player",
  "profiles",
] as const;

export interface SecretsIn {
  nasPassword?: string;
  debridKey?: string;
  acmeRoot?: string;
  /** an adopted Jellyfin's API key, when Loge cannot read one from its database */
  jellyfinKey?: string;
  /** the login of the VPN in `sources.vpn` */
  vpnLogin?: VpnLoginIn;
}

export class Desired {
  readonly path: string;
  private readonly store: Store;
  constructor(dataDir: string, store: Store) {
    this.path = join(dataDir, "loge.yaml");
    this.store = store;
  }

  raw(): Record<string, unknown> {
    if (existsSync(this.path)) return (parse(readFileSync(this.path, "utf8")) as Record<string, unknown>) ?? {};
    return this.store.get<Record<string, unknown>>("panel.draft") ?? {};
  }

  current(): Config | undefined {
    try {
      return parseConfig(this.raw(), "loge.yaml");
    } catch {
      return undefined;
    }
  }

  exists(): boolean {
    return existsSync(this.path);
  }

  /** Validate the entire merged configuration before changing any live secret, including deletions. */
  save(sections: Record<string, unknown>, sec: SecretsIn = {}): { valid: boolean; error?: string } {
    // only a zone being saved now: one from an older loge.yaml must not block every other page
    const zone = typeof sections.timezone === "string" ? timeZoneProblem(sections.timezone) : undefined;
    if (zone) throw new Error(`timezone: ${zone}`);
    const raw = this.patch(sections, sec);
    let config: Config;
    try {
      config = parseConfig(raw);
    } catch (e) {
      // Before storage is configured, the wizard saves incomplete sections as a draft.
      // A draft cannot safely retain a typed secret or claim that it was saved.
      if (this.exists() || Object.values(sec).some(Boolean)) throw e;
      this.store.set("panel.draft", raw);
      return { valid: false, error: (e as Error).message };
    }
    // Save the prior bytes of each changed file only for the duration of this synchronous save.
    // If any write fails, undo the earlier writes in reverse order. This cannot recover a power cut.
    const undo: (() => void)[] = [];
    try {
      this.writeSecrets(sec, undo);
      saveConfig(this.path, config);
    } catch (error) {
      const failures: unknown[] = [];
      for (const restore of undo.reverse()) {
        try {
          restore();
        } catch (e) {
          failures.push(e);
        }
      }
      if (failures.length)
        throw new AggregateError(
          [error, ...failures],
          "Save failed and some credentials could not be restored. Check the data volume.",
        );
      throw error;
    }
    // YAML now takes precedence. A stale draft is harmless, and a cleanup error after
    // commit must not tell the caller that their new settings were rejected.
    try {
      if (this.store.get("panel.draft") !== undefined) this.store.set("panel.draft", undefined);
    } catch {
      console.warn("Configuration saved, but the old setup draft could not be cleared.");
    }
    return { valid: true };
  }

  private writeSecrets(sec: SecretsIn, undo: (() => void)[]) {
    const put = (name: string, value?: string, clear = false) => {
      if (!value && !clear) return;
      const path = join(this.store.secretsDir, name);
      const old = this.store.hasSecret(name) ? readFileSync(path) : undefined;
      if (clear) rmSync(path, { force: true });
      else if (value) this.store.setSecret(name, value.trim());
      undo.push(() => (old ? writeDurable(path, old, 0o600) : rmSync(path, { force: true })));
    };
    put("nas.pass", sec.nasPassword);
    put("debrid.key", sec.debridKey);
    // whole and with its provider: nothing of an earlier login may stay behind in it
    if (sec.vpnLogin) put(VPN_LOGIN, this.vpnFile(sec.vpnLogin));
    put("jellyfin.apikey", sec.jellyfinKey);
    put("acme-root.pem", sec.acmeRoot, sec.acmeRoot === "");
  }

  /** The provider `patch` checked this login for; `save` has not written loge.yaml yet when it writes the secrets. */
  private vpnFor = "";

  private vpnFile(l: VpnLoginIn): string {
    const kind = vpnProvider(this.vpnFor)?.login;
    const keep: VpnLoginIn =
      kind === "file"
        ? { file: l.file }
        : {
            user: l.user?.trim(),
            password: l.password?.trim(),
            ...(kind === "certificate" ? { certificate: l.certificate, key: l.key } : {}),
          };
    return JSON.stringify({ provider: this.vpnFor, ...keep });
  }

  /** The provider the saved VPN login belongs to. */
  private savedVpn(): string | undefined {
    if (!this.store.hasSecret(VPN_LOGIN)) return undefined;
    try {
      return (JSON.parse(this.store.secret(VPN_LOGIN)) as { provider?: string }).provider;
    } catch {
      return undefined;
    }
  }

  /** Storage and access checks only write temporary files. */
  trial(sections: Record<string, unknown>, sec: SecretsIn = {}) {
    const raw = this.patch(sections, sec, true);
    if (sec.nasPassword) this.store.setSecret("nas.pass.trial", sec.nasPassword.trim());
    if (sec.acmeRoot) this.store.setSecret("acme-root.pem.trial", sec.acmeRoot.trim());
    return raw;
  }

  /** Plan file references using the pending values without changing the stored credentials. */
  private patch(sections: Record<string, unknown>, sec: SecretsIn, trial = false): Record<string, unknown> {
    for (const [key, value] of Object.entries(sec)) {
      if (typeof value === "string" && value && !value.trim()) throw new Error(`${key} cannot contain only whitespace`);
    }
    const raw = structuredClone(this.raw());
    for (const k of SECTIONS) if (k in sections && sections[k] !== undefined) raw[k] = structuredClone(sections[k]);
    const file = (name: string, value?: string) => join(this.store.secretsDir, trial && value ? `${name}.trial` : name);

    const storage = raw.storage as { nas?: { type?: string; passwordFile?: string } } | undefined;
    if (storage?.nas?.type === "smb") {
      if (sec.nasPassword || this.store.hasSecret("nas.pass"))
        storage.nas.passwordFile = file("nas.pass", sec.nasPassword);
      else delete storage.nas.passwordFile;
    }
    const sources = raw.sources as { debrid?: { keyFile?: string }; vpn?: { provider?: string } } | undefined;
    if (sources?.debrid) sources.debrid.keyFile = file("debrid.key");
    if (sec.vpnLogin || ("sources" in sections && sources?.vpn)) {
      const provider = sources?.vpn?.provider ?? "";
      const problem =
        sec.vpnLogin || this.savedVpn() !== provider ? vpnLoginProblem(provider, sec.vpnLogin ?? {}) : undefined;
      if (problem) throw new Error(problem);
      this.vpnFor = provider;
    }
    const access = raw.access as { acme?: { caRoot?: string } } | undefined;
    if (access?.acme) {
      if (sec.acmeRoot || (sec.acmeRoot === undefined && this.store.hasSecret("acme-root.pem")))
        access.acme.caRoot = file("acme-root.pem", sec.acmeRoot);
      else delete access.acme.caRoot;
    }
    return raw;
  }

  secretsSet() {
    return {
      nas: this.store.hasSecret("nas.pass"),
      debrid: this.store.hasSecret("debrid.key"),
      /** the provider whose login is saved */
      vpn: this.savedVpn() ?? null,
      acmeRoot: this.store.hasSecret("acme-root.pem"),
      jellyfinKey: this.store.hasSecret("jellyfin.apikey"),
    };
  }
}
