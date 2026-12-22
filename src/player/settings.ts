// The player's settings: sent by the controller (or the desktop) through `PUT /internal/config` and kept in
// `<data>/settings.json`, so the player works after a reboot without waiting for the controller (docs/player.md §2.5).
// The hash lets the wiring step see "nothing changed" and report zero changes on a second Apply.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeDurable } from "../fsutil.ts";
import { type PlayerSettings, PlayerSettingsSchema } from "./contracts.ts";
// Shared with the controller's wiring step, so both sides compute the same hash.
import { settingsHash } from "./settings-hash.ts";

export class SettingsStore {
  readonly #file: string;
  #current: PlayerSettings | null = null;
  #hash: string | null = null;
  readonly #listeners: ((s: PlayerSettings) => void)[] = [];

  constructor(dataDir: string) {
    this.#file = join(dataDir, "settings.json");
  }

  get file(): string {
    return this.#file;
  }

  /** Reads the saved file. A missing or invalid file leaves the player unconfigured; the controller sends it again. */
  load(): { ok: boolean; reason?: string } {
    if (!existsSync(this.#file)) return { ok: false, reason: "missing" };
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.#file, "utf8"));
    } catch {
      return { ok: false, reason: "unreadable" };
    }
    const parsed = PlayerSettingsSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, reason: "invalid" };
    this.#set(parsed.data);
    return { ok: true };
  }

  current(): PlayerSettings | null {
    return this.#current;
  }

  hash(): string | null {
    return this.#hash;
  }

  /** Validated settings in; written only when they differ, so an unchanged Apply touches nothing. */
  save(settings: PlayerSettings): { hash: string; changed: boolean } {
    const parsed = PlayerSettingsSchema.parse(settings);
    const hash = settingsHash(parsed);
    if (hash === this.#hash) return { hash, changed: false };
    mkdirSync(join(this.#file, ".."), { recursive: true });
    writeDurable(this.#file, `${JSON.stringify(parsed, null, 2)}\n`, 0o600);
    this.#set(parsed);
    return { hash, changed: true };
  }

  /** Called after every change, for caches that depend on the settings (sealing key, proxy list). */
  onChange(fn: (s: PlayerSettings) => void): void {
    this.#listeners.push(fn);
  }

  #set(s: PlayerSettings): void {
    this.#current = s;
    this.#hash = settingsHash(s);
    for (const fn of this.#listeners) fn(s);
  }
}
