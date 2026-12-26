// What the config parser needs to know about plugins: ids, rules and folders. No service or wiring code here, so
// config.ts and storage.ts can import it without pulling in the whole engine.

import { DEBRID_SERVICES } from "../debridServices.ts";

export const PLUGIN_IDS = [
  "core",
  "requests",
  "downloads",
  "streaming",
  "subtitles",
  "audiobooks",
  "favourites",
  "player",
] as const;
export type PluginId = (typeof PLUGIN_IDS)[number];
export type Mode = "download" | "streaming" | "hybrid";

/** What the user watches; decides which *arr apps, libraries and folders exist. */
export const CONTENT_IDS = ["movies", "series", "anime"] as const;
export type ContentId = (typeof CONTENT_IDS)[number];
const CONTENT_NAMES: Record<ContentId, string> = { movies: "films", series: "series", anime: "anime" };

export interface PluginMeta {
  /** base = follows from the mode (the panel sets it); optional = a switch in the panel */
  kind: "base" | "optional";
  title: string;
  summary: string;
  requires?: PluginId[];
  /** only possible in these modes */
  modes?: Mode[];
  /** ticked when the mode is chosen for the first time */
  defaultOn?: boolean;
  /** folders below the media root this plugin's services use (created and write-tested with the rest) */
  folders?: string[];
  /** only useful with one of these kinds of content */
  content?: ContentId[];
  /**
   * The containers of a plugin the setup may go on without when they do not start (`goOnWithout`). Not the player's:
   * without it there is nothing Loge's own to watch in, so its failure has to be solved, not skipped.
   */
  skippable?: string[];
}

export const META: Record<PluginId, PluginMeta> = {
  core: { kind: "base", title: "Core", summary: "Jellyfin, the media server" },
  requests: {
    kind: "optional",
    title: "Requests",
    summary: "a requests page for your household (Seerr)",
    defaultOn: true,
    content: ["movies", "series", "anime"],
    skippable: ["seerr"],
  },
  downloads: {
    kind: "base",
    title: "Downloads",
    summary: "Prowlarr, Sonarr, Radarr, a download client, FlareSolverr and Recyclarr",
    modes: ["download", "hybrid"],
    content: ["movies", "series", "anime"],
  },
  streaming: {
    kind: "base",
    title: "Streaming",
    summary: "AIOStreams and the Gelato plugin in Jellyfin",
    modes: ["streaming", "hybrid"],
    content: ["movies", "series", "anime"],
  },
  subtitles: {
    kind: "optional",
    title: "Subtitles",
    summary: "Bazarr fetches subtitles in your languages for downloaded films and series",
    requires: ["downloads"],
    defaultOn: true,
    content: ["movies", "series", "anime"],
    skippable: ["bazarr"],
  },
  audiobooks: {
    kind: "optional",
    title: "Audiobooks and podcasts",
    summary: "Audiobookshelf, with apps for phones; files in Audiobooks/ and Podcasts/",
    folders: ["Audiobooks", "Podcasts"],
    skippable: ["audiobookshelf"],
  },
  favourites: {
    kind: "optional",
    title: "Keep favourites",
    summary: "a film marked as favourite in Jellyfin is downloaded and kept, the rest stays streamed",
    requires: ["downloads", "streaming"],
    modes: ["hybrid"],
    defaultOn: true,
    content: ["movies"],
  },
  // B2.3: off by default until playback is verified on real devices (docs/player.md §0.4)
  player: {
    kind: "optional",
    title: "Player",
    summary: "Loge's own app for films, series and requests, in any browser (preview)",
    defaultOn: false,
    content: ["movies", "series", "anime"],
  },
};

/** Why this set of plugins cannot run in this mode, one sentence per problem (empty = fine). */
export function pluginProblems(
  plugins: readonly string[],
  mode: Mode,
  content: readonly ContentId[] = ["movies", "series"],
): string[] {
  const out: string[] = [];
  for (const id of plugins) {
    const m = META[id as PluginId];
    if (!m) {
      out.push(`unknown plugin "${id}"`);
      continue;
    }
    if (m.modes && !m.modes.includes(mode))
      out.push(`${m.title} only works in mode ${m.modes.map((x) => MODE_NAMES[x]).join(" or ")}`);
    const why = contentMissing(m, content);
    if (why) out.push(`${m.title} ${why}`);
    const missing = (m.requires ?? []).filter((r) => !plugins.includes(r));
    if (missing.length) out.push(`${m.title} needs ${missing.map((r) => META[r].title).join(" and ")}`);
  }
  return out;
}

const MODE_NAMES: Record<Mode, string> = { download: "Downloads only", streaming: "Streaming only", hybrid: "Hybrid" };

/** Why a plugin cannot be switched on with these plugins and this mode (undefined = it can). */
export function unavailable(
  id: PluginId,
  plugins: readonly string[],
  mode: Mode,
  content: readonly ContentId[] = ["movies", "series"],
): string | undefined {
  const m = META[id];
  const why = contentMissing(m, content);
  if (why) return why;
  if (m.modes && !m.modes.includes(mode)) return `only in mode ${m.modes.map((x) => MODE_NAMES[x]).join(" or ")}`;
  for (const r of m.requires ?? []) {
    if (plugins.includes(r)) continue;
    const rm = META[r];
    if (rm.modes && !rm.modes.includes(mode)) return `needs ${rm.title}, which mode ${MODE_NAMES[mode]} does not have`;
    return `needs ${rm.title}; switch it on first`;
  }
  return undefined;
}

/**
 * The plugins to switch off so that the setup can go on after a run in which steps of these services failed; undefined
 * when that is no way out: something else failed too, or nothing the user picked would be left.
 */
export function goOnWithout(
  failed: readonly string[],
  plugins: readonly string[],
  content: readonly ContentId[],
): PluginId[] | undefined {
  const off = PLUGIN_IDS.filter((id) => plugins.includes(id) && META[id].skippable?.some((s) => failed.includes(s)));
  if (!off.length || !failed.every((s) => off.some((id) => META[id].skippable?.includes(s)))) return undefined;
  return content.length || plugins.some((id) => id !== "core" && !off.includes(id as PluginId)) ? off : undefined;
}

function contentMissing(m: PluginMeta, content: readonly ContentId[]): string | undefined {
  if (!m.content || m.content.some((k) => content.includes(k))) return undefined;
  return `needs ${m.content.map((k) => CONTENT_NAMES[k]).join(" or ")}`;
}

/**
 * What each service is for, and its own name: nobody has to know the project names to read a result or an error. The
 * plain id stays in logs, in JSON and in what the command line prints for other programs.
 */
const SERVICE_ROLES: Record<string, readonly [role: string, name?: string]> = {
  jellyfin: ["Media server", "Jellyfin"],
  radarr: ["Film downloads", "Radarr"],
  sonarr: ["Series downloads", "Sonarr"],
  prowlarr: ["Download search", "Prowlarr"],
  rdtclient: ["Download client", "rdt-client"],
  qbittorrent: ["Download client", "qBittorrent"],
  flaresolverr: ["Access to protected sites", "FlareSolverr"],
  recyclarr: ["Quality rules", "Recyclarr"],
  aiostreams: ["Stream search", "AIOStreams"],
  seerr: ["Requests", "Seerr"],
  bazarr: ["Subtitles", "Bazarr"],
  audiobookshelf: ["Audiobooks", "Audiobookshelf"],
  player: ["Loge player"],
  discovery: ["Server finder for player apps"],
  caddy: ["Front door", "Caddy"],
  tailscale: ["Private network", "Tailscale"],
  // not services, but a run's rows name them the same way
  storage: ["Storage"],
  docker: ["Docker"],
  loge: ["Loge"],
  panel: ["Loge panel"],
  ...Object.fromEntries(DEBRID_SERVICES.map((d) => [d.id, ["Debrid service", d.name] as const])),
};

/** A service as a person reads it, its role first: "Subtitles (Bazarr)". An id without a role stays as it is. */
export function serviceName(id: string): string {
  const [role, name] = SERVICE_ROLES[id] ?? [id];
  return name ? `${role} (${name})` : role;
}

/** The category each *arr app gives its downloads; the download client keeps them in a folder of that name. */
export const DOWNLOAD_CATEGORY = { radarr: "movies", sonarr: "tv" } as const;

/** The *arr apps the content needs: Radarr for films, Sonarr for series and anime. */
export function arrApps(content: readonly ContentId[]): ("radarr" | "sonarr")[] {
  return [
    ...(content.includes("movies") ? (["radarr"] as const) : []),
    ...(content.includes("series") || content.includes("anime") ? (["sonarr"] as const) : []),
  ];
}
