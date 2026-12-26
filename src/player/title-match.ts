// Does a title fit what somebody has typed so far? Written "über", "uber", "UEBER" or "Über", it is the same word here.
// Shared by the server, which picks the suggestions, and the SPA, which keeps the ones that still fit while new ones are
// on their way; so it imports nothing.

/** Letters that Unicode does not take apart into a plain one and its mark. */
const LETTERS: Record<string, string> = { ß: "ss", æ: "ae", œ: "oe", ø: "o", ł: "l", đ: "d", ð: "d", þ: "th", ı: "i" };
/** The other way to write them where a keyboard has no such key. */
const SPELT: Record<string, string> = { ä: "ae", ö: "oe", ü: "ue", ø: "oe", å: "aa" };

/** Lower case, without accents, apostrophes and punctuation, one space between words. */
export function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\p{M}'’ʼ`]/gu, "")
    .toLowerCase()
    .replace(/[ßæœøłđðþı]/g, (x) => LETTERS[x] ?? x)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(" ");
}

/** The ways a text may be written: "Über" → "uber", "ueber". */
export function forms(text: string): string[] {
  const spelt = text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[äöüøå]/g, (x) => SPELT[x] ?? x);
  return [...new Set([fold(text), fold(spelt)])].filter(Boolean);
}

const compact = (folded: string): string => folded.replaceAll(" ", "");

function rankOf(name: string, q: string): number | null {
  if (name === q) return 0;
  if (name.startsWith(q)) return 1;
  if (name.includes(` ${q}`)) return 2;
  // "Lowtide" and "Low-Tide"
  if (compact(name).startsWith(compact(q))) return 3;
  const words = name.split(" ");
  if (q.split(" ").every((w) => words.some((x) => x.startsWith(w)))) return 4;
  // inside a word, as Jellyfin's own search has it: "light" in "Moonlight"
  return q.length >= 3 && name.includes(q) ? 5 : null;
}

/** How well one of the names fits, 0 is best; null: not at all. Both sides as `forms` gives them. */
export function matchRank(names: readonly string[], typed: readonly string[]): number | null {
  let best: number | null = null;
  for (const name of names) {
    for (const q of typed) {
      const rank = rankOf(name, q);
      if (rank !== null && (best === null || rank < best)) best = rank;
    }
  }
  return best;
}
