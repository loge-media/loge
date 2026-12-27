// What a stream's name says about it: resolution, HDR, size and audio languages. Stream versions come from the
// add-ons through Gelato before Jellyfin has probed them, so their media streams are often empty and the name is all
// there is. The parser is generic and tolerant of emoji, flags and any separators.
//
// To check on a real install (docs/player.md §0.2, question 1): what Loge's AIOStreams formatter actually writes into the
// names that reach Jellyfin. The table in test/player-stream-names.test.ts is built from common release styles.
import { isoFromRelease3 } from "./languages.ts";

/**
 * What AIOStreams writes before the film's English title on a file from the user's own debrid account
 * (src/wire/own-files.ts): "🔎 Found by title: Harbor".
 */
export const FOUND_BY_TITLE = "🔎 Found by title:";
/** … and after it when even the year does not say that the file is the film. */
export const MAYBE_ANOTHER = "❔ May be another film";

export interface StreamName {
  /** the raw name without leading emoji, whitespace collapsed; null when nothing is left */
  name: string | null;
  height: number | null;
  /** "DV", "HDR10+", "HDR10", "HDR", or null */
  hdr: string | null;
  sizeGb: number | null;
  /** bits per second, as AIOStreams writes it ("📊 4.2 Mbps") */
  bitrate: number | null;
  /** two-letter codes in the order they appear, plus "multi" for multi-language releases */
  languages: string[];
  /** whether the debrid service has the file; null when the name does not say */
  ready: boolean | null;
}

const B = "(?<![A-Za-z0-9])";
const E = "(?![A-Za-z0-9])";

const HEIGHTS: Array<[RegExp, number | null]> = [
  [new RegExp(`${B}(4320|2160|1440|1080|720|576|480|360)[pi]${E}`, "i"), null],
  [new RegExp(`${B}8K${E}`, "i"), 4320],
  [new RegExp(`${B}(4K|UHD)${E}`, "i"), 2160],
  [new RegExp(`${B}QHD${E}`, "i"), 1440],
  [new RegExp(`${B}FHD${E}`, "i"), 1080],
  // Loge's format (src/wire/own-files.ts) has only these for the smaller ones. "HD" by itself is in "HD-Rip", too.
  [/💿 HD(?![A-Za-z0-9])/u, 720],
  [/💩 Low Quality/u, 480],
];

const HDRS: Array<[RegExp, string]> = [
  [new RegExp(`${B}(DV|DoVi|DOVI)${E}|Dolby[\\s._-]?Vision`, "i"), "DV"],
  [/HDR10(\+|Plus)/i, "HDR10+"],
  [new RegExp(`${B}HDR10(?![A-Za-z0-9+])`, "i"), "HDR10"],
  [new RegExp(`${B}(HDR|HLG)${E}`, "i"), "HDR"],
];

const SIZE = /(\d+(?:[.,]\d+)?)\s*(TiB|TB|GiB|GB|MiB|MB)(?![A-Za-z])/i;
const SIZE_FACTOR: Record<string, number> = {
  tb: 1000,
  tib: 1099.511627776,
  gb: 1,
  gib: 1.073741824,
  mb: 0.001,
  mib: 0.001048576,
};

const BITRATE = /📊 (\d+(?:\.\d+)?) ([KMG])bps/u;
const BIT_FACTOR: Record<string, number> = { K: 1e3, M: 1e6, G: 1e9 };

const ENCODES: Array<[RegExp, string]> = [
  [new RegExp(`${B}(HEVC|[hx]\\.?265)${E}`, "i"), "hevc"],
  [new RegExp(`${B}(AVC|[hx]\\.?264)${E}`, "i"), "h264"],
  [new RegExp(`${B}AV1${E}`, "i"), "av1"],
];

/** The video codec a stream's name gives, for as long as Jellyfin has not looked into the file. */
export const codecInName = (name: string | null): string | null =>
  ENCODES.find(([re]) => re.test(name ?? ""))?.[1] ?? null;

/** Flags as releases use them: the country of the language, so GB and US both mean English. */
const FLAGS: Record<string, string> = {
  GB: "en",
  US: "en",
  AU: "en",
  DE: "de",
  AT: "de",
  FR: "fr",
  IT: "it",
  ES: "es",
  MX: "es",
  PT: "pt",
  BR: "pt",
  NL: "nl",
  SE: "sv",
  NO: "no",
  DK: "da",
  FI: "fi",
  PL: "pl",
  CZ: "cs",
  HU: "hu",
  RO: "ro",
  GR: "el",
  TR: "tr",
  RU: "ru",
  UA: "uk",
  JP: "ja",
  KR: "ko",
  CN: "zh",
  TW: "zh",
  HK: "zh",
  SA: "ar",
  IL: "he",
  IN: "hi",
  TH: "th",
  VN: "vi",
};

const NAMES: Record<string, string> = {
  english: "en",
  german: "de",
  deutsch: "de",
  french: "fr",
  français: "fr",
  francais: "fr",
  truefrench: "fr",
  italian: "it",
  italiano: "it",
  spanish: "es",
  español: "es",
  espanol: "es",
  castellano: "es",
  latino: "es",
  portuguese: "pt",
  português: "pt",
  dutch: "nl",
  swedish: "sv",
  norwegian: "no",
  danish: "da",
  finnish: "fi",
  polish: "pl",
  czech: "cs",
  hungarian: "hu",
  romanian: "ro",
  greek: "el",
  turkish: "tr",
  russian: "ru",
  ukrainian: "uk",
  japanese: "ja",
  korean: "ko",
  chinese: "zh",
  mandarin: "zh",
  cantonese: "zh",
  arabic: "ar",
  hebrew: "he",
  hindi: "hi",
  tamil: "ta",
  telugu: "te",
  thai: "th",
  vietnamese: "vi",
  indonesian: "id",
};

/** A language by its English name ("Japanese"), as two letters. */
export const isoFromName = (name: string): string | null =>
  (Object.hasOwn(NAMES, name.toLowerCase()) && NAMES[name.toLowerCase()]) || null;

/** Upper-case two-letter codes that count as languages; others ("DV", "TS", "UK" for the country) do not. */
const CODES2 = new Set(
  "EN DE FR IT ES PT NL SV NO DA FI PL CS HU RO EL TR RU JA KO ZH AR HE HI TH VI".split(" ").map((c) => c),
);
/** Upper-case three-letter codes; only those that are not also ordinary words in release names. */
const CODES3 = new Set(
  "ENG GER DEU FRE FRA ITA SPA JPN KOR RUS POR CHI ZHO DUT NLD SWE NOR DAN FIN POL CZE CES HUN TUR ARA HEB HIN THA VIE UKR GRE ELL RUM RON".split(
    " ",
  ),
);

const TOKENS = /\p{Regional_Indicator}{2}|[\u{1F310}\u{1F30D}\u{1F30E}\u{1F30F}]|[\p{L}\p{N}]+/gu;
const LEADING = /^(?:\s|\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|\uFE0F|\u200D|[|·•:-])+/u;

function flagCountry(flag: string): string {
  return [...flag].map((ch) => String.fromCharCode((ch.codePointAt(0) ?? 0) - 0x1f1e6 + 65)).join("");
}

export function streamLanguages(raw: string): string[] {
  const out: string[] = [];
  const add = (code: string | null | undefined) => {
    if (code && !out.includes(code)) out.push(code);
  };
  const tokens = raw.match(TOKENS) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] ?? "";
    const lower = t.toLowerCase();
    if (/^\p{Regional_Indicator}{2}$/u.test(t)) add(FLAGS[flagCountry(t)]);
    else if (/^[\u{1F310}\u{1F30D}\u{1F30E}\u{1F30F}]$/u.test(t)) add("multi");
    else if (lower === "multi" || lower === "multilang" || lower === "multilanguage") add("multi");
    else if (lower === "dual" && tokens[i + 1]?.toLowerCase() === "audio") add("multi");
    else if (lower === "dualaudio") add("multi");
    else if (NAMES[lower]) add(NAMES[lower]);
    else if (t.length === 2 && CODES2.has(t)) add(lower);
    else if (t.length === 3 && CODES3.has(t)) add(isoFromRelease3(t));
  }
  return out;
}

export function parseStreamName(raw: string | null | undefined): StreamName {
  // what follows is about the film, not the file
  const text = ((raw ?? "").split(FOUND_BY_TITLE)[0] ?? "").replace(/\s+/g, " ").trim();
  const name = text.replace(LEADING, "").trim() || null;

  let height: number | null = null;
  for (const [re, fixed] of HEIGHTS) {
    const m = re.exec(text);
    if (m) {
      height = fixed ?? Number(m[1]);
      break;
    }
  }

  const hdr = HDRS.find(([re]) => re.test(text))?.[1] ?? null;

  const size = SIZE.exec(text);
  const sizeGb = size
    ? Math.round(
        Number((size[1] ?? "0").replace(",", ".")) * (SIZE_FACTOR[(size[2] ?? "gb").toLowerCase()] ?? 1) * 10,
      ) / 10
    : null;

  const rate = BITRATE.exec(text);
  const bitrate = rate ? Math.round(Number(rate[1]) * (BIT_FACTOR[rate[2] ?? "M"] ?? 1e6)) : null;

  // as Loge has AIOStreams write it (src/wire/own-files.ts)
  const ready = text.includes("❌ Not Ready") ? false : text.includes("⚡Ready") ? true : null;

  return { name, height, hdr, sizeGb, bitrate, languages: streamLanguages(text), ready };
}

/** What changes in the name of one and the same file: whether it is ready, its seeders, its age, a note. */
const PASSING = /⚡Ready|❌ Not Ready|📌 In your account|🌱 \S+|📅 \S+|ℹ️[^\n]*/gu;
const GROUP = /🏷️ (\S+)/u;

/** The part of the name that stays. */
const plain = (name: string | null | undefined): string =>
  (name?.split(FOUND_BY_TITLE)[0] ?? "").replace(PASSING, "").replace(/\s+/g, " ").trim();

/**
 * The same file in a newer list, by its name. AIOStreams encrypts part of a stream's address anew each time it makes the
 * list, and Jellyfin's id for a stream comes from the address, so the id does not last. The size may differ a little: for
 * a file the service did not have yet it is the torrent's.
 */
export function sameFile<T extends { Name?: string | null | undefined }>(name: string | null | undefined, list: T[]) {
  const [text = ""] = (name ?? "").split(FOUND_BY_TITLE);
  const mine = plain(text);
  if (!mine) return undefined;
  const exact = list.find((x) => plain(x.Name) === mine);
  if (exact) return exact;
  const group = GROUP.exec(text)?.[1];
  const me = parseStreamName(text);
  if (!group || !me.sizeGb) return undefined;
  const close = list.filter((x) => {
    const it = parseStreamName(x.Name);
    return (
      GROUP.exec(x.Name ?? "")?.[1] === group &&
      it.height === me.height &&
      it.hdr === me.hdr &&
      Math.abs((it.sizeGb ?? 0) - (me.sizeGb ?? 0)) <= 0.1 * (me.sizeGb ?? 0)
    );
  });
  // two that are alike are two files
  return close.length === 1 ? close[0] : undefined;
}

/** Stricter, for what must not go on with another film: exactly this name, and no second one that has it. */
export function onlyFile<T extends { Name?: string | null | undefined }>(name: string | null | undefined, list: T[]) {
  const mine = plain(name);
  const same = mine ? list.filter((x) => plain(x.Name) === mine) : [];
  return same.length === 1 ? same[0] : undefined;
}
