// Language codes as the player hands them out: two-letter ISO 639-1 in lower case. Jellyfin reports audio and
// subtitle tracks in ISO 639-2 (`eng`, `ger`/`deu`), stream names use codes, names or flags.

/** ISO 639-2 (bibliographic and terminology forms) → ISO 639-1, for the languages releases commonly carry. */
const ISO3: Record<string, string> = {
  ara: "ar",
  bul: "bg",
  cat: "ca",
  chi: "zh",
  zho: "zh",
  cze: "cs",
  ces: "cs",
  dan: "da",
  dut: "nl",
  nld: "nl",
  ell: "el",
  gre: "el",
  eng: "en",
  est: "et",
  fas: "fa",
  per: "fa",
  fin: "fi",
  fra: "fr",
  fre: "fr",
  ger: "de",
  deu: "de",
  // Swiss German has no two-letter code of its own; it is listed as German so a preference for "de" finds it.
  gsw: "de",
  heb: "he",
  hin: "hi",
  hrv: "hr",
  hun: "hu",
  ice: "is",
  isl: "is",
  ind: "id",
  ita: "it",
  jpn: "ja",
  kor: "ko",
  lav: "lv",
  lit: "lt",
  may: "ms",
  msa: "ms",
  nob: "no",
  nno: "no",
  nor: "no",
  pol: "pl",
  por: "pt",
  ron: "ro",
  rum: "ro",
  rus: "ru",
  slk: "sk",
  slo: "sk",
  slv: "sl",
  spa: "es",
  srp: "sr",
  swe: "sv",
  tam: "ta",
  tel: "te",
  tha: "th",
  tur: "tr",
  ukr: "uk",
  vie: "vi",
};

const ISO1 = new Set(Object.values(ISO3));

/** A track's language (`eng`, `en`, `en-US`, `ger`) as two letters; null when unknown or not a language. */
export function toIso1(code: string | null | undefined): string | null {
  if (!code) return null;
  const c = code.trim().toLowerCase().split(/[-_]/)[0] ?? "";
  if (c.length === 3) return ISO3[c] ?? null;
  if (c.length === 2 && /^[a-z]{2}$/.test(c)) return c;
  return null;
}

/** Upper-case three-letter codes as releases write them (`ENG`, `GER`). */
export const isoFromRelease3 = (code: string): string | null => ISO3[code.toLowerCase()] ?? null;

export const isKnownIso1 = (code: string): boolean => ISO1.has(code);
