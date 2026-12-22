// loge.yaml of Loge Desktop: the same file and schema as on a server, with the parts that make no sense on one laptop
// fixed. It is valid from the first start, so the wizard only has to ask about taste and sources.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Config, loadConfig, parseConfig, saveConfig } from "../config.ts";
import { userLocale } from "./system.ts";

/** The sections the desktop's panel may change; everything else in loge.yaml follows from the edition. */
export const DESKTOP_SECTIONS = ["content", "presets", "sources", "timezone", "locale"] as const;

/** The only account, for the panel and for Jellyfin. Nobody types it: the launcher signs the browser in. */
export const DESKTOP_USER = "loge";

function fixed(
  dataDir: string,
): Pick<Config, "version" | "storage" | "access" | "mode" | "plugins" | "hardware" | "adopt"> {
  const { version, storage, access, mode, plugins, hardware, adopt } = parseConfig({
    version: 1,
    // required by the schema; the desktop edition stores no media
    storage: { media: join(dataDir, "media"), downloads: join(dataDir, "media", "downloads") },
    // "proxy" is the mode without Loge's Caddy: every service answers on its own port
    access: { mode: "proxy" },
    mode: "streaming",
    plugins: ["core", "streaming", "player"],
  });
  return { version, storage, access, mode, plugins, hardware, adopt };
}

/** Create loge.yaml on the first start; put the fixed parts back when somebody edited them. Returns the config. */
export function ensureConfig(dataDir: string, locale = userLocale()): Config {
  const path = join(dataDir, "loge.yaml");
  if (existsSync(path)) {
    const have = loadConfig(path);
    const { debrid } = have.sources;
    // the data folder may have been moved; the panel keeps the key in it
    const sources = debrid
      ? { ...have.sources, debrid: { ...debrid, keyFile: join(dataDir, "secrets", "debrid.key") } }
      : have.sources;
    const want = parseConfig({ ...have, ...fixed(dataDir), sources, admin: { user: DESKTOP_USER } }, path);
    if (JSON.stringify(want) !== JSON.stringify(have)) saveConfig(path, want);
    return want;
  }
  const l = new Intl.Locale(locale.locale);
  const config = parseConfig({
    ...fixed(dataDir),
    admin: { user: DESKTOP_USER },
    timezone: locale.timeZone || "Etc/UTC",
    locale: { language: l.language, country: l.region ?? "US" },
  });
  saveConfig(path, config);
  return config;
}
