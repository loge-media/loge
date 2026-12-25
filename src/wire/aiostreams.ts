// AIOStreams: one user whose config comes from the presets (language, quality) and the user's own sources.
// The add-on catalog is read from AIOStreams at runtime; Loge ships no add-on names.
import { createHash } from "node:crypto";
import type { Config } from "../config.ts";
import { type Ctx, done, type Outcome, ok } from "../ctx.ts";
import { http, json } from "../http.ts";
import { password } from "../secrets.ts";
import { FORMAT, fromAddons, isOwnFiles, ownFilms } from "./own-files.ts";

interface PresetMeta {
  ID: string;
  NAME: string;
  DESCRIPTION?: string;
  SUPPORTED_RESOURCES: string[];
  SUPPORTED_SERVICES?: string[];
  SUPPORTED_STREAM_TYPES?: string[];
  OPTIONS: { id: string; default?: unknown; required?: boolean; options?: { value?: unknown }[] }[];
}

/**
 * Picked add-ons AIOStreams would refuse: they name services they work through, none of them is set up here (no debrid
 * account, or no key yet), and they cannot fall back to plain torrents. Left out of the config instead of failing it.
 */
export function unusableAddons(c: Config, presets: PresetMeta[], debridKey: string | undefined): string[] {
  const service = c.sources.debrid && debridKey ? c.sources.debrid.provider : undefined;
  return c.sources.streamAddons
    .map((a) => (typeof a === "string" ? a : a.type))
    .filter((id) => {
      const p = presets.find((x) => x.ID === id);
      const services = p?.SUPPORTED_SERVICES ?? [];
      return (
        !!p &&
        services.length > 0 &&
        !(service && services.includes(service)) &&
        !(p.SUPPORTED_STREAM_TYPES ?? []).includes("p2p")
      );
    });
}

interface Status {
  data: { settings: { presets: PresetMeta[]; services: Record<string, unknown> } };
}

/** Metadata catalog for search (TMDB). It finds titles, not streams. */
const META_PRESET = "tmdb-addon";

const LANG: Record<string, string> = {
  en: "English",
  de: "German",
  fr: "French",
  it: "Italian",
  es: "Spanish",
  nl: "Dutch",
  pl: "Polish",
  pt: "Portuguese",
  ja: "Japanese",
  ko: "Korean",
  zh: "Chinese",
  unknown: "Unknown",
  original: "Original",
};

const RES = ["2160p", "1440p", "1080p", "720p", "576p", "480p", "360p", "240p", "144p", "Unknown"];

export async function catalog(ctx: Ctx): Promise<Status["data"]["settings"]> {
  return (await json<Status>(`${ctx.url("aiostreams")}/api/v1/status`)).data.settings;
}

function presetEntry(meta: PresetMeta, instanceId: string, options: Record<string, unknown>) {
  const opts: Record<string, unknown> = {};
  for (const o of meta.OPTIONS) if (o.default !== undefined && o.default !== null) opts[o.id] = o.default;
  return { type: meta.ID, instanceId, enabled: true, options: { name: meta.NAME, ...opts, ...options } };
}

/**
 * The language of titles and descriptions. TMDB has hardly any for German in Austria or Switzerland and falls back to
 * English there; a pair the add-on does not offer gets the language's first.
 */
export function catalogLanguage(c: Config, meta: PresetMeta): string {
  const { language, country } = c.locale;
  if (language === "en") return "en-US";
  if (language === "de") return "de-DE";
  const wanted = `${language}-${country}`;
  const offered = (meta.OPTIONS.find((o) => o.id === "language")?.options ?? []).map((o) => String(o.value));
  if (offered.length === 0 || offered.includes(wanted)) return wanted;
  return offered.find((o) => o.startsWith(`${language}-`)) ?? wanted;
}

/** The full AIOStreams user config Loge wants (without secrets it cannot know: the debrid key is passed in). */
export function buildConfig(c: Config, presets: PresetMeta[], debridKey: string | undefined, resting: string[] = []) {
  const find = (id: string) => {
    const p = presets.find((x) => x.ID === id);
    if (!p)
      throw new Error(`AIOStreams has no add-on "${id}" (its catalog lists ${presets.length}; see GET /api/v1/status)`);
    return p;
  };
  const meta = find(META_PRESET);
  const list = [presetEntry(meta, "meta", { language: catalogLanguage(c, meta), resources: ["catalog", "meta"] })];
  const skip = [...unusableAddons(c, presets, debridKey), ...resting];
  c.sources.streamAddons.forEach((a, i) => {
    const { type, options } = typeof a === "string" ? { type: a, options: {} } : a;
    if (skip.includes(type)) return;
    list.push(presetEntry(find(type), `s${i}`, { timeout: 6000, resources: ["stream"], ...options }));
  });

  // Only when it is in the list: AIOStreams drops an unknown id from a filter, and one without ids is for every add-on.
  const ownAddons = list.filter((p) => isOwnFiles(find(p.type)));
  const own = ownAddons.map((p) => p.instanceId);
  const ownNames = [...new Set(ownAddons.map((p) => String(p.options.name)))];
  const films = own.length ? ownFilms(ownNames) : undefined;

  const q = c.presets.quality;
  const preferredResolutions =
    q === "4k" ? RES : ["1080p", "2160p", ...RES.filter((r) => r !== "1080p" && r !== "2160p")];
  const langs = (l: string[]) => l.map((x) => LANG[x]).filter((x): x is string => !!x);
  const languages = languageRanking(langs(c.presets.language.prefer), !!(c.sources.debrid && debridKey));
  const rank = [...languages, ...(films?.ranked ?? [])];

  return {
    services:
      c.sources.debrid && debridKey
        ? [{ id: c.sources.debrid.provider, enabled: true, credentials: { apiKey: debridKey } }]
        : [],
    presets: list,
    formatter: FORMAT,
    // Only debrid/usenet links: nothing is ever streamed from (or uploaded to) a swarm.
    excludedStreamTypes: c.sources.debrid ? ["p2p"] : [],
    excludedQualities: ["CAM", "SCR", "TS", "TC"],
    // The user's own files must name the episode. From a pack in the account AIOStreams picks one file, and takes the
    // biggest when it cannot read the episode in the names or the pack does not have it: "Play" then started episode 22
    // for every episode of a series (2026-12-22, #127). The other add-ons search for the episode and stay as they are:
    // they also find it under another numbering (S02E01 for the 13th episode), which this filter would drop.
    // Films: own-files.ts.
    ...(films ? { seasonEpisodeMatching: { enabled: true, strict: true, addons: own } } : {}),
    excludedStreamExpressions: [
      ...(films
        ? [{ expression: `seasonPack(${fromAddons(ownNames)}, 'onlySeasons')`, enabled: true }, ...films.excluded]
        : []),
      ...cutList(langs(c.presets.language.prefer), films?.last),
    ],
    excludedVisualTags: ["3D", "AI", "Upscaled", "H-OU", "H-SBS"],
    ...(q === "compatible" ? { excludedResolutions: ["2160p", "1440p"] } : {}),
    preferredResolutions,
    preferredQualities: [
      "WEB-DL",
      "BluRay",
      "BluRay REMUX",
      "WEBRip",
      "HDRip",
      "HC HD-Rip",
      "DVDRip",
      "HDTV",
      "Unknown",
    ],
    preferredVisualTags: q === "compatible" ? [] : ["HDR+DV", "DV", "HDR10", "HDR", "HLG", "10bit"],
    ...(q === "compatible" ? { preferredEncodes: ["AVC"] } : {}),
    requiredLanguages: langs(c.presets.language.require),
    preferredLanguages: langs(c.presets.language.prefer),
    ...(rank.length ? { rankedStreamExpressions: rank } : {}),
    // The same file reached through several add-ons is listed once, so the list has room for other releases.
    deduplicator: {
      enabled: true,
      keys: ["filename", "infoHash"],
      cached: "single_result",
      uncached: "single_result",
      p2p: "single_result",
      http: "single_result",
    },
    sortCriteria: {
      // Not by "library" (is in the user's account): cached files start as fast, and it put a spin-off's episode 3 first.
      global: [
        { key: "cached", direction: "desc" },
        { key: "resolution", direction: "desc" },
        ...(languages.length ? [{ key: "streamExpressionScore", direction: "desc" }] : []),
        { key: "language", direction: "desc" },
        ...(q === "compatible" ? [{ key: "encode", direction: "desc" }] : [{ key: "visualTag", direction: "desc" }]),
        { key: "quality", direction: "desc" },
        { key: "size", direction: "desc" },
      ],
    },
    size: {
      global:
        q === "4k"
          ? { movies: [0, 80_000_000_000], series: [0, 15_000_000_000] }
          : { movies: [0, 30_000_000_000], series: [0, 6_000_000_000] },
    },
  };
}

/**
 * Cuts the sorted list off: 10 per resolution and 20 in all. With 1080p first, the next resolution (4K, or 720p for
 * "compatible") still gets its own rows. A film has more releases in those two than there are rows, so there was no 720p
 * for a slow line (docs/player.md §2.7e). Some come on top, and change nothing else in the list: the best two, also when
 * nobody knows the data rate; the best three small ones, and two small ones of each listed language.
 *
 * These are expressions, not AIOStreams' own `resultLimits`: its limit for the whole list also takes what is kept with
 * `passthrough(…, 'limit')` (v2.36.0), so nothing can come on top of a full list. They belong at the end of the excluded
 * expressions, which AIOStreams reads one after the other once the streams are sorted. An excluded expression takes out
 * what it returns, unless that is kept with `passthrough(…, 'excluded')`.
 * `last`: streams that go to the end of the list (own-files.ts). They take no row either.
 */
export function cutList(languages: string[], last?: string) {
  const expression = (e: string) => ({ expression: e, enabled: true as const });
  const keep = (streams: string) => expression(`passthrough(${streams}, 'excluded')`);
  const rows = last ? `negate(${last}, streams)` : "streams";
  const hd = `resolution(${rows}, '720p')`;
  // AIOStreams works the data rate out from the size and the film's length
  const small = `bitrate(${hd}, 1, '4 Mbps')`;
  return [
    ...(last ? [keep(last)] : []),
    keep(`slice(${hd}, 0, 2)`),
    keep(`slice(${small}, 0, 3)`),
    ...languages.filter((n) => n !== "Unknown").map((n) => keep(`slice(language(${small}, '${n}'), 0, 2)`)),
    expression(`negate(perGroup(${rows}, 'resolution', 10), streams)`),
    expression(`slice(${rows}, 20)`),
  ];
}

/**
 * How the user's audio languages rank streams. AIOStreams' own language sort counts only a stream's best language and
 * comes after the resolution, and the list is cut at 20: with "original, English, German" every English release came
 * first, a German one never made it into the list (2026-11-15). So each listed language adds to a stream's score
 * (the first the most: 2^(n-1-i), so a release with English and German beats one with English only), and the score
 * sorts streams within their resolution. On top, for each language after the first named one, up to 3 releases that
 * have none of the languages before it (with "original, English, German": a German-only release) get a bonus larger
 * than any sum and so are listed first in their resolution, where the per-resolution limit cannot drop them. With
 * debrid only cached ones: an uncached release cannot be played right away.
 */
export function languageRanking(names: string[], debrid: boolean) {
  const list = names.filter((n) => n !== "Unknown");
  const n = list.length;
  const q = (l: string[]) => l.map((x) => `'${x}'`).join(", ");
  const out: { expression: string; score: number; enabled: true }[] = [];
  if (n < 2) return out;
  list.forEach((l, i) => {
    out.push({ expression: `language(streams, ${q([l])})`, score: 2 ** (n - 1 - i), enabled: true });
  });
  // Only after the first named language: AIOStreams does not tag every release in the original language as "Original"
  // (seen on the VM: Russian releases with an English track), so a reserve for English after "Original" picked those.
  const firstNamed = list.findIndex((l) => l !== "Original");
  list.forEach((l, i) => {
    if (i <= firstNamed || l === "Original") return;
    const only = `negate(language(streams, ${q(list.slice(0, i))}), language(streams, ${q([l])}))`;
    out.push({ expression: `slice(${debrid ? `cached(${only})` : only}, 0, 3)`, score: 2 ** n, enabled: true });
  });
  return out;
}

interface UserCreds {
  uuid: string;
  password: string;
  encryptedPassword: string;
}

export function manifestUrl(ctx: Pick<Ctx, "store"> & Partial<Pick<Ctx, "native" | "url">>): string | undefined {
  const u = ctx.store.get<{ uuid: string; encryptedPassword: string }>("aiostreams");
  if (!u) return undefined;
  // as Jellyfin reaches AIOStreams: by name on the loge network, in Loge Desktop on this computer
  const base = ctx.native && ctx.url ? ctx.url("aiostreams") : "http://aiostreams:3000";
  return `${base}/stremio/${u.uuid}/${u.encryptedPassword}/manifest.json`;
}

/** How long an add-on whose public instance did not answer is left out before the next try. */
const RETRY_AFTER_MS = 24 * 3600_000;

/** The picked add-on an AIOStreams error is about ("Request for manifest for X timed out…"), if any. */
function addonInError(msg: string, c: Config, presets: PresetMeta[]): string | undefined {
  const picked = c.sources.streamAddons.map((a) => (typeof a === "string" ? a : a.type));
  return picked.find((id) => {
    const name = presets.find((p) => p.ID === id)?.NAME;
    return !!name && /manifest|timed out|fetch|reach|respond/i.test(msg) && msg.includes(name);
  });
}

/**
 * Whether AIOStreams still has the user Loge made: not after its volume was removed. Only its clear "no" counts; any
 * other answer is an error, so that a passing one never leads to a second user.
 */
async function knowsUser(url: string, uuid: string): Promise<boolean> {
  const res = await http(`${url}/api/v1/user?uuid=${encodeURIComponent(uuid)}`, { method: "HEAD" });
  if (res.status === 200) return true;
  if (res.status === 400) return false;
  throw new Error(`AIOStreams answered ${res.status} when asked for Loge's user; try again`);
}

export async function user(ctx: Ctx): Promise<Outcome> {
  const A = ctx.url("aiostreams");
  const settings = await catalog(ctx);
  if (ctx.config.sources.debrid && !(ctx.config.sources.debrid.provider in settings.services)) {
    throw new Error(`AIOStreams does not know the debrid service "${ctx.config.sources.debrid.provider}"`);
  }
  const key = ctx.secrets.debridKey();
  const nameOf = (id: string) => settings.presets.find((p) => p.ID === id)?.NAME ?? id;
  const left = unusableAddons(ctx.config, settings.presets, key).map(nameOf);
  // Public add-on instances come and go; AIOStreams refuses the whole config when one does not answer. Such an add-on is
  // left out (and tried again a day later) as long as the rest works.
  const down = ctx.store.get<Record<string, number>>("aiostreams.unreachable") ?? {};
  const now = Date.now();
  const resting = () => Object.keys(down).filter((id) => now - (down[id] ?? 0) < RETRY_AFTER_MS);
  const note = () =>
    (ctx.config.sources.debrid && !key ? " (no debrid key yet)" : "") +
    (left.length ? `; left out (needs a debrid service): ${left.join(", ")}` : "") +
    (resting().length
      ? `; left out for now (not answering, tried again within a day): ${resting().map(nameOf).join(", ")}`
      : "");

  const stored = ctx.store.get<{ uuid: string; encryptedPassword: string; hash: string }>("aiostreams");
  const state = stored && (await knowsUser(A, stored.uuid)) ? stored : undefined;
  for (let attempt = 0; ; attempt++) {
    const config = buildConfig(ctx.config, settings.presets, key, resting());
    const hash = createHash("sha256").update(JSON.stringify(config)).digest("hex");
    try {
      if (state && ctx.secrets.has("aiostreams.password")) {
        const creds: UserCreds = { ...state, password: ctx.secrets.get("aiostreams.password") };
        if (state.hash === hash) return ok(`user ${state.uuid.slice(0, 8)}, config unchanged${note()}`);
        const basic = Buffer.from(`${creds.uuid}:${creds.password}`).toString("base64");
        await json(`${A}/api/v1/user`, {
          method: "PUT",
          headers: { Authorization: `Basic ${basic}` },
          body: { config },
        });
        ctx.store.set("aiostreams", { ...state, hash });
        return done(`config updated (${config.presets.length - 1} stream add-ons)${note()}`);
      }
      const pw = ctx.secrets.get("aiostreams.password", () => password(24));
      const res = await json<{ data: { uuid: string; encryptedPassword: string } }>(`${A}/api/v1/user`, {
        body: { config, password: pw },
      });
      ctx.store.set("aiostreams", { uuid: res.data.uuid, encryptedPassword: res.data.encryptedPassword, hash });
      const created = stored ? "created again, AIOStreams did not know the old one" : "created";
      return done(
        `user ${res.data.uuid.slice(0, 8)} ${created} (${config.presets.length - 1} stream add-ons)${note()}`,
      );
    } catch (e) {
      const id = addonInError((e as Error).message, ctx.config, settings.presets);
      if (!id || resting().includes(id) || attempt >= 5) throw e;
      console.log(`aiostreams: leaving out ${nameOf(id)} for now: ${(e as Error).message}`);
      down[id] = now;
      ctx.store.set("aiostreams.unreachable", down);
    } finally {
      // entries older than a day go: their add-on is tried again
      const expired = Object.keys(down).filter((id) => !resting().includes(id));
      if (expired.length) {
        for (const id of expired) delete down[id];
        ctx.store.set("aiostreams.unreachable", down);
      }
    }
  }
}
