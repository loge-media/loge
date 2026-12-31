// The few Jellyfin paths a browser may load through the player's `/jf/` prefix (docs/player.md §0.3 D2), and how the
// upstream path is rebuilt from the match. Nothing outside this list reaches Jellyfin from a browser. The request path
// is never forwarded as received: only the captured, validated parts are, in Jellyfin's spelling.
import { MEDIA_PREFIX } from "./contracts.ts";
import { AT_PARAM, LEAD_PARAM } from "./hls-time.ts";

/** A Jellyfin item or media source id: 32 hex characters, or the dashed GUID that HLS addresses use. */
const ID = "([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
const IMAGE_TYPES = "(Primary|Backdrop|Thumb|Logo|Banner|Art|Disc)";
const VIDEO_EXT = "(mp4|m4v|mkv|webm|mov|ts|m2ts|avi)";

export type MediaKind = "image" | "stream" | "playlist" | "segment" | "subtitle";

interface Rule {
  kind: MediaKind;
  re: RegExp;
  build: (m: RegExpExecArray) => string;
}

const RULES: Rule[] = [
  {
    kind: "image",
    re: new RegExp(`^/items/${ID}/images/${IMAGE_TYPES}(?:/([0-9]{1,3}))?$`, "i"),
    build: (m) => `/Items/${m[1]}/Images/${cap(m[2] ?? "")}${m[3] ? `/${m[3]}` : ""}`,
  },
  {
    kind: "stream",
    re: new RegExp(`^/videos/${ID}/stream(?:\\.${VIDEO_EXT})?$`, "i"),
    build: (m) => `/Videos/${m[1]}/stream${m[2] ? `.${(m[2] ?? "").toLowerCase()}` : ""}`,
  },
  {
    kind: "playlist",
    re: new RegExp(`^/videos/${ID}/(master|main)\\.m3u8$`, "i"),
    build: (m) => `/videos/${m[1]}/${(m[2] ?? "").toLowerCase()}.m3u8`,
  },
  {
    kind: "segment",
    re: new RegExp(`^/videos/${ID}/hls1/([A-Za-z0-9_]{1,32})/(-?[0-9]{1,6})\\.(ts|mp4|m4s)$`, "i"),
    build: (m) => `/videos/${m[1]}/hls1/${m[2]}/${m[3]}.${(m[4] ?? "").toLowerCase()}`,
  },
  {
    kind: "subtitle",
    re: new RegExp(`^/videos/${ID}/${ID}/subtitles/([0-9]{1,4})(?:/([0-9]{1,12}))?/stream\\.vtt$`, "i"),
    build: (m) => `/Videos/${m[1]}/${m[2]}/Subtitles/${m[3]}${m[4] ? `/${m[4]}` : ""}/Stream.vtt`,
  },
];

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

/** Token parameters, in any spelling Jellyfin has ever used; removed from every address the player hands out. */
const TOKEN_KEYS = new Set(["apikey", "api_key", "x-emby-token", "x-mediabrowser-token", "token"]);

/**
 * Older ways to say what the path and `mediaSourceId` say, which would win over them: `params` packs a whole request
 * into one value, `liveStreamId` names a stream that is open already. Films need neither.
 */
const OVERRIDES = new Set(["params", "livestreamid"]);
/** For the player's own server (hls-time.ts); Jellyfin would write it into every address of the playlist. */
const IN_PLAYLIST = new Set([AT_PARAM.toLowerCase(), LEAD_PARAM.toLowerCase()]);
/** The path of a subtitle says these already. */
const IN_SUBTITLE_PATH = new Set(["itemid", "mediasourceid", "index", "format"]);

export interface MediaMatch {
  kind: MediaKind;
  /** the upstream path, rebuilt from the match (without the prefix) */
  path: string;
  /** the title it belongs to, as in the path */
  itemId: string;
  /** every version the request names: in its query, or in the path of a subtitle */
  sourceIds: string[];
  /** the query to send upstream: only known keys, no tokens */
  query: string;
}

/**
 * Match a browser's request path below the prefix (`/jf/…`) and query string. `undefined` means 404. The path is the raw
 * one from the request line: anything percent-encoded, doubled or dotted is refused rather than decoded.
 */
export function matchMedia(rawPath: string, rawQuery = ""): MediaMatch | undefined {
  if (!rawPath.toLowerCase().startsWith(`${MEDIA_PREFIX}/`)) return undefined;
  const rest = rawPath.slice(MEDIA_PREFIX.length);
  if (rest.length > 300 || /%|\\|\/\/|\/\.|;|\0/.test(rest)) return undefined;
  for (const r of RULES) {
    const m = r.re.exec(rest);
    if (!m) continue;
    const query = cleanQuery(rawQuery, r.kind === "subtitle" ? IN_SUBTITLE_PATH : IN_PLAYLIST);
    // An SVG would run script on the player's origin if it were ever opened as a page. Checked after decoding, since
    // Jellyfin reads `%66ormat` and `FORMAT` as `format` too.
    if (
      r.kind === "image" &&
      [...new URLSearchParams(query)].some(([k, v]) => /^format$/i.test(k) && !/^(jpg|jpeg|png|webp)$/i.test(v))
    ) {
      return undefined;
    }
    const sourceIds = [...new URLSearchParams(query)].filter(([k]) => /^mediasourceid$/i.test(k)).map(([, v]) => v);
    if (r.kind === "subtitle") sourceIds.push(m[2] ?? "");
    return { kind: r.kind, path: r.build(m), itemId: m[1] ?? "", sourceIds, query };
  }
  return undefined;
}

/**
 * The query to pass on: Jellyfin's media endpoints read many encoder parameters, and the variant playlists it writes
 * carry them all, so plain parameters pass; tokens never do (the player adds its own header), and odd names, long
 * values and what the path says already (`without`, in lower case) are dropped.
 */
export function cleanQuery(raw: string, without: ReadonlySet<string> = new Set()): string {
  const out = new URLSearchParams();
  let n = 0;
  for (const [k, v] of new URLSearchParams(raw)) {
    const key = k.toLowerCase();
    if (TOKEN_KEYS.has(key) || OVERRIDES.has(key) || without.has(key)) continue;
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(k) || v.length > 512) continue;
    if (++n > 80) break;
    out.append(k, v);
  }
  return out.toString();
}

/** A query part's name, decoded and in lower case; a malformed escape is compared as written instead of throwing. */
function paramName(part: string): string {
  const raw = (part.split("=")[0] ?? "").replace(/\+/g, " ");
  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

/** Remove token parameters from an address (relative or absolute), keeping everything else as it was. */
export function stripToken(url: string): string {
  const q = url.indexOf("?");
  if (q < 0) return url;
  const base = url.slice(0, q);
  const kept = url
    .slice(q + 1)
    .split("&")
    .filter((p) => p && !TOKEN_KEYS.has(paramName(p)));
  return kept.length ? `${base}?${kept.join("&")}` : base;
}

/** An HLS playlist from Jellyfin with every token removed from its URI lines and `URI="…"` attributes. */
export function stripPlaylist(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      if (line.startsWith("#")) return line.replace(/URI="([^"]*)"/g, (_, u: string) => `URI="${stripToken(u)}"`);
      return line.trim() ? stripToken(line) : line;
    })
    .join("\n");
}

/** A Jellyfin path (as in `TranscodingUrl`, starting with `/`) as the address the browser uses on the player. */
export const mediaUrl = (jellyfinPath: string): string => `${MEDIA_PREFIX}${stripToken(jellyfinPath)}`;

/** Headers on every `/jf/` answer: a file from the library must never run as a page on the player's origin. */
export const MEDIA_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
};

/** Content types a `/jf/` answer may have, by kind; anything else is replaced by `application/octet-stream`. */
export const MEDIA_TYPES: Record<MediaKind, RegExp> = {
  image: /^image\/(jpeg|png|webp|gif|avif)\b/i,
  stream: /^(video|audio)\/[\w.+-]+|^application\/(octet-stream|x-matroska)\b/i,
  playlist: /^(application\/(vnd\.apple\.mpegurl|x-mpegurl)|audio\/mpegurl)\b/i,
  segment: /^(video\/(mp2t|mp4|iso\.segment)|audio\/mp4|application\/octet-stream)\b/i,
  subtitle: /^text\/vtt\b/i,
};
