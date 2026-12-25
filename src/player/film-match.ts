// Is a file from the user's own debrid account the film it is listed under? The add-ons for own files search the
// account by title and also find sequels and remakes. AIOStreams drops what is surely another film
// (src/wire/own-files.ts); whether the player may start one of the others by itself is decided here, because only the
// player knows the film's names in the user's language and the original.
//
// All there is to go by is the text AIOStreams writes (own-files.ts, FORMAT): "🎬 Harbor 2 (2004)", and on own files
// "🔎 Found by title: Harbor", with the film's English title. scripts/smoke-streams.ts checks both with the real thing.
import { FOUND_BY_TITLE, MAYBE_ANOTHER, streamLanguages } from "./stream-names.ts";

export interface Film {
  /** the names the film is known by: Jellyfin's (in the server's language) and the original one */
  titles: (string | null | undefined)[];
  year: number | null | undefined;
}

const ROMAN = ["", "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x"];
const WORDS = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const PART = new Set(["part", "pt", "teil", "chapter", "kapitel", "vol", "volume", "episode"]);

interface Title {
  words: string[];
  /** the same for "Spider-Man", "Spiderman" and "Spider Man" */
  key: string;
  /** the numbers in it but 1, which many names leave out: "2" for "Part II" */
  numbers: string;
}

/** "Häfen: Part Two" → hafen 2, "Harbor Vol. 1" → harbor. */
function read(title: string): Title {
  const raw = title
    .normalize("NFD")
    .replace(/[\p{M}'’]/gu, "")
    .toLowerCase()
    .replace(/ß/g, "ss")
    .replace(/([aou])e/g, "$1") // ä is written "ae" in many names, or "a"
    .replace(/&/g, " and ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const words: string[] = [];
  const numbers: string[] = [];
  raw.forEach((w, i) => {
    if (PART.has(w) && i > 0 && i < raw.length - 1) return;
    const afterPart = PART.has(raw[i - 1] ?? "") && i > 1;
    const roman = i > 0 ? ROMAN.indexOf(w) : -1;
    const spelt = WORDS.indexOf(w);
    const n = /^\d+$/.test(w) ? Number(w) : roman > 0 ? roman : afterPart && spelt > 0 ? spelt : 0;
    if (n === 1 && (afterPart || i === raw.length - 1) && i > 0) return;
    if (n > 1) numbers.push(`${n}`);
    words.push(n ? `${n}` : spelt > 0 ? `${spelt}` : w);
  });
  return { words, key: words.join(""), numbers: numbers.sort().join() };
}

/** "Harbor German" → "Harbor": a language before the year is no part of the title. */
function withoutLanguages(title: string): string {
  const words = title.split(" ");
  while (words.length > 1 && streamLanguages(words.at(-1) ?? "").length > 0) words.pop();
  return words.join(" ");
}

/** The film's English title from the text of an own file; null for every other stream. */
function foundFor(text: string): string | null {
  const [, title] = text.split(FOUND_BY_TITLE);
  if (title !== undefined) return title.split("\n")[0]?.trim() ?? "";
  // from before Loge wrote its own format; Jellyfin keeps such texts until it asks again
  return text.includes("📌 Library") ? "" : null;
}

/** Whether something speaks against this stream being the film. False for every stream that is no own file. */
export function unsureFilm(film: Film, streamName: string | null | undefined): boolean {
  const text = streamName ?? "";
  const english = foundFor(text);
  if (english === null) return false;
  if (text.includes(MAYBE_ANOTHER)) return true;
  const line = /🎬 ([^\n\p{Extended_Pictographic}]*)/u.exec(text)?.[1]?.trim() ?? "";
  // without a year nothing is certain; "(2003-2007)" is a pack's
  let [, name, year] = /^(.*?)\s*\((\d{4})\)$/.exec(line) ?? [];
  if (!name || !year) return true;
  // "Harbor 2003 (2021)": the year of a new cut follows the film's
  if (film.year && name.endsWith(` ${film.year}`)) [name, year] = [name.slice(0, -5), `${film.year}`];
  const known = [...film.titles, english].map((t) => read(t ?? "")).filter((t) => t.key);
  const file = [read(name), read(withoutLanguages(name))];
  const same = known.some((k) => file.some((f) => f.key === k.key));
  if (!film.year) return !same;
  const off = Math.abs(Number(year) - film.year);
  if (same) return off > 1;
  // Another name with exactly the film's year is a translation, unless it has another number, or words of a name the
  // film is known by: "Harbor Lights" was found for "Harbor" because of them.
  const [f] = file as [Title, Title];
  return off > 0 || !known.some((k) => k.numbers === f.numbers) || known.some((k) => shares(f, k));
}

function shares(f: Title, k: Title): boolean {
  return f.words[0] === k.words[0] || ` ${f.words.join(" ")} `.includes(` ${k.words.join(" ")} `);
}
