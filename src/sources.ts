// Which entries of Prowlarr's and AIOStreams' catalogs fit this server. Only the catalogs' own metadata and the user's
// settings decide; Loge names no indexer or add-on (see scripts/check-sources).

/** Newznab top categories Radarr (movies) and Sonarr (TV, anime included) search, for the content the user picked. */
export function searchedCategories(content: readonly string[]): number[] {
  return [
    ...(content.includes("movies") ? [2000] : []),
    ...(content.includes("series") || content.includes("anime") ? [5000] : []),
  ];
}

const LANG_NAMES: Record<string, string> = {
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
};
export const langName = (code: string) => LANG_NAMES[code] ?? code;

/** The languages an indexer may be in: English (most releases are labelled so), the wanted audio, the UI locale. */
export function sourceLanguages(c: {
  presets?: { language?: { require?: string[]; prefer?: string[] } };
  locale?: { language?: string };
}): string[] {
  const l = c.presets?.language;
  const all = ["en", ...(l?.require ?? []), ...(l?.prefer ?? []), c.locale?.language ?? "en"];
  return [...new Set(all.map((x) => x.toLowerCase().split("-")[0] ?? x))].filter(
    (x) => x && x !== "original" && x !== "unknown",
  );
}

/** Anime-only or adult catalogs say so in their description; general ones name films, TV or series too. Anime-only ones
 *  count as niche unless the user watches anime. */
const ANIME = /\banime\b/i;
const ADULT = /hentai|doujin|\bxxx\b|porn|\badult\b/i;
const BROAD = /\bmovies?\b|\bfilms?\b|\btv\b|\bseries\b|\bgeneral\b/i;
export const niche = (text: string, anime = false) =>
  (ADULT.test(text) || (!anime && ANIME.test(text))) && !BROAD.test(text);

export interface IndexerMeta {
  protocol: string;
  privacy: string;
  language: string;
  categories: number[];
  search: boolean;
  text: string;
}

/** Usable without an account, by what Loge downloads with (torrents; there is no usenet client), for films or series,
 *  in one of the user's languages, not an anime-only or adult site. */
export function indexerFits(
  d: IndexerMeta,
  langs: string[],
  content: readonly string[] = ["movies", "series"],
): boolean {
  const lang = d.language.toLowerCase().split("-")[0] ?? "";
  const cats = searchedCategories(content);
  return (
    d.protocol === "torrent" &&
    d.privacy === "public" &&
    d.search &&
    d.categories.some((c) => cats.includes(Math.floor(c / 1000) * 1000)) &&
    (!lang || langs.includes(lang)) &&
    !niche(d.text, content.includes("anime"))
  );
}

export interface AddonMeta {
  /** AIOStreams' stream types: debrid, http, p2p, usenet, live */
  types: string[];
  /** debrid services it can use */
  services: string[];
  /** needs an account or server of its own (a required option without default) */
  setup: boolean;
  text: string;
}

/** Streams films or series Jellyfin can play: through the user's debrid service, or as plain HTTP links from an add-on
 *  that needs no service at all (one that lists services wants one of them even for its links); nothing to set up first;
 *  not anime-only or adult. Torrent (p2p), usenet and live-TV-only add-ons need more than Loge has. */
export function addonFits(a: AddonMeta, provider?: string, anime = false): boolean {
  const playable =
    (!!provider && a.types.includes("debrid") && a.services.includes(provider)) ||
    (a.types.includes("http") && (a.services.length === 0 || (!!provider && a.services.includes(provider))));
  return playable && !a.setup && !niche(a.text, anime);
}

/** AIOStreams refuses more than 15 add-ons by default, and every add-on makes each search slower. */
export const AUTO_ADDONS = 10;

/** Loge's pick: the fitting add-ons, those that use the debrid service first, in the catalog's order, at most AUTO_ADDONS. */
export function pickAddons<T extends AddonMeta>(fitting: T[]): T[] {
  return [
    ...fitting.filter((a) => a.types.includes("debrid")),
    ...fitting.filter((a) => !a.types.includes("debrid")),
  ].slice(0, AUTO_ADDONS);
}
