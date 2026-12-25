// Is a file from the user's own debrid account the film it is listed under? The add-ons for own files search the
// account by title and also find sequels and remakes. AIOStreams drops what is provably another film
// (src/wire/own-files.ts) and lists the rest last, but the player ranks versions itself, so it has to know too.
//
// All there is to go by is the text AIOStreams writes (formatter "prism"): "🎬 Harbor 2 (2004)", and "📌 Library" for own
// files. scripts/smoke-streams.ts checks both against the real thing.
import { streamLanguages } from "./stream-names.ts";

export interface Film {
  /** the names the film is known by: Jellyfin's (in the server's language) and the original one */
  titles: (string | null | undefined)[];
  year: number | null | undefined;
}

const ROMAN: Record<string, string> = { ii: "2", iii: "3", iv: "4", vi: "6", vii: "7", viii: "8", ix: "9" };

/** "Harbor: Low-Tide II" → "harbor low tide 2" */
function plain(title: string): string {
  const words = title
    .normalize("NFD")
    .replace(/[\p{M}'’]/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  return words.map((w) => ROMAN[w] ?? w).join(" ");
}

/** "Harbor German" → "Harbor": a language before the year is no part of the title. */
function withoutLanguages(title: string): string {
  const words = title.split(" ");
  while (words.length > 1 && streamLanguages(words.at(-1) ?? "").length > 0) words.pop();
  return words.join(" ");
}

/** Whether nothing proves that this stream is the film. False for every stream that is not from the user's account. */
export function unsureFilm(film: Film, streamName: string | null | undefined): boolean {
  const text = streamName ?? "";
  if (!text.includes("📌 Library")) return false;
  const line = /🎬 ([^\n\p{Extended_Pictographic}]*)/u.exec(text)?.[1]?.trim() ?? "";
  // without a year nothing is certain; "(2003-2007)" is a pack's
  const [, name, year] = /^(.*?)\s*\((\d{4})\)$/.exec(line) ?? [];
  if (name === undefined || !year) return true;
  const known = film.titles.map((t) => plain(t ?? "")).filter(Boolean);
  const title = plain(name);
  const same = known.includes(title) || known.includes(plain(withoutLanguages(name)));
  if (!film.year) return !same;
  const off = Math.abs(Number(year) - film.year);
  if (off > 1) return true;
  if (same) return false;
  // Another name with exactly the year is a translation, unless it is the title and more ("Harbor Lights").
  return off === 1 || !title || known.some((k) => ` ${title} `.includes(` ${k} `));
}
