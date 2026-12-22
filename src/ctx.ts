// Shared run context for planning, reconciling and wiring.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { type Config, parseConfig, saveConfig } from "./config.ts";
import type { Docker } from "./docker.ts";
import type { NativeServices } from "./native.ts";
import { hex, password, readFileSecret, type Store } from "./secrets.ts";
import type { VpnLoginIn } from "./vpnProviders.ts";

export const SERVICE_PASSWORD = "services.pass";
const LEGACY_PASSWORD = "admin.pass";
export const VPN_LOGIN = "vpn.json";

export class Secrets {
  private readonly store: Store;
  private readonly config: Config;
  constructor(store: Store, config: Config) {
    this.store = store;
    this.config = config;
  }

  apiKey(service: string): string {
    return this.store.secret(`${service}.apikey`, () => hex(16));
  }

  aiostreamsSecret(): string {
    return this.store.secret("aiostreams.secret", () => hex(32));
  }

  /**
   * The password of the login Loge gives the services (Jellyfin's first user, the *arr apps, the download client,
   * Audiobookshelf): generated once, never typed by anyone, and shown in the panel as the login for apps. It is not the
   * panel's password, which exists only as a hash in panel.db (#25): a service sees this one whenever somebody signs
   * in to it, and must not learn from it how to get into the panel.
   */
  servicePassword(): string {
    return this.store.secret(SERVICE_PASSWORD, () => password(20));
  }

  /**
   * Up to 0.2.1 the services had the password of `admin.passwordFile` (the panel's own, saved in plain text as
   * secrets/admin.pass). While that file is still there, steps that cannot set a login with an API key use it to get in
   * once and change the password; a run without failures then deletes it (`finishServicePassword`).
   */
  legacyPassword(): string | undefined {
    const named = this.config.admin.passwordFile ? readFileSecret(this.config.admin.passwordFile) : undefined;
    return named ?? (this.store.hasSecret(LEGACY_PASSWORD) ? this.store.secret(LEGACY_PASSWORD) : undefined);
  }

  debridKey(): string | undefined {
    const d = this.config.sources.debrid;
    return d ? readFileSecret(d.keyFile) : undefined;
  }

  /** The login of the VPN in loge.yaml; undefined when none is saved, or the saved one is another provider's. */
  vpnLogin(): VpnLoginIn | undefined {
    if (!this.store.hasSecret(VPN_LOGIN)) return undefined;
    try {
      const { provider, ...login } = JSON.parse(this.store.secret(VPN_LOGIN)) as VpnLoginIn & { provider: string };
      return provider === this.config.sources.vpn?.provider ? login : undefined;
    } catch {
      // the parser's message would quote the file
      throw new Error(`secrets/${VPN_LOGIN} cannot be read. Enter the VPN's login again on Sources`);
    }
  }

  get(name: string, make?: () => string): string {
    return this.store.secret(name, make);
  }

  set(name: string, value: string): void {
    this.store.setSecret(name, value);
  }

  has(name: string): boolean {
    return this.store.hasSecret(name);
  }
}

/** How a result line that is green but should be read starts; the panel shows these above the groups. */
export const WARNING = "warning: ";

export type Status = "done" | "ok" | "failed" | "skipped";

export interface StepResult {
  service: string;
  step: string;
  status: Status;
  detail?: string;
}

export interface Ctx {
  config: Config;
  /** Loge Desktop has none (any use throws) and sets `native` instead */
  docker: Docker;
  native?: NativeServices;
  store: Store;
  secrets: Secrets;
  /** base URL to reach a service from wherever the controller runs */
  url(service: string): string;
  /** container id of a managed service (Loge Desktop: its process id) */
  container(service: string): string | undefined;
  log(msg: string): void;
}

/** What a wiring step returns: done = changed something, ok = already in the desired state. */
export type Outcome = { status: "done" | "ok" | "skipped"; detail?: string };
export const done = (detail?: string): Outcome => ({ status: "done", detail });
export const ok = (detail?: string): Outcome => ({ status: "ok", detail });
export const skipped = (detail?: string): Outcome => ({ status: "skipped", detail });

/**
 * The end of the move from one shared password to the services' own (#25), after a run in which every step passed: the
 * plain-text copy of the old password goes, and loge.yaml no longer names it. A password file of the user's own outside
 * /data/secrets is left where it is. Returns what was done, or undefined when there was nothing to do.
 */
export function finishServicePassword(dataDir: string, store: Store): string | undefined {
  const did: string[] = [];
  const old = join(store.secretsDir, LEGACY_PASSWORD);
  if (existsSync(old)) {
    rmSync(old, { force: true });
    did.push(`deleted the saved copy of the old password (secrets/${LEGACY_PASSWORD})`);
  }
  const path = join(dataDir, "loge.yaml");
  try {
    const raw = parse(readFileSync(path, "utf8")) as { admin?: { passwordFile?: string } } | null;
    const named = raw?.admin?.passwordFile;
    if (raw?.admin && named !== undefined) {
      delete raw.admin.passwordFile;
      saveConfig(path, parseConfig(raw, path));
      const own = dirname(resolve(named)) === resolve(store.secretsDir);
      did.push(
        own
          ? "loge.yaml no longer names a password file"
          : `loge.yaml no longer names ${named}; that file is not used any more and can be deleted`,
      );
    }
  } catch {
    // no loge.yaml in the data folder (a CLI run with --config), or one that does not parse: nothing to tidy there
  }
  return did.length ? did.join("; ") : undefined;
}
