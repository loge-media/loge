// The hash of the player's settings, so the controller's wiring step can tell "nothing changed" without reading the
// secrets back (docs/player.md §2.5). Both sides import this file: the player answers `GET /internal/config` with it.
import { createHash } from "node:crypto";
import type { PlayerSettings } from "./contracts.ts";

/** JSON with object keys sorted at every level, so key order never changes the hash. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

/** sha256, hex, of the canonical JSON of the settings. */
export const settingsHash = (s: PlayerSettings): string => createHash("sha256").update(canonical(s)).digest("hex");
