// Files that are in the user's debrid account already. The add-ons for them search the account by title, which also
// finds a sequel or a remake: "Play" then started part 2 of a film (2026-12-25). Every other add-on asks for the film
// itself.
//
// AIOStreams' own title and year matching is refused without a TMDB key, which Loge does not have. These stream
// expressions need none: AIOStreams always knows the film's English title and year. They cannot normalise a title, so a
// name they cannot read counts as unclear, never as wrong. scripts/smoke-streams.ts runs them in the real AIOStreams.

/**
 * Is this add-on of AIOStreams' catalog one for the user's own files? Loge names no add-on, and the catalog has no field
 * for it, but its description says so ("Access your debrid library …", v2.36.0). The smoke test fails when that changes.
 */
export const isOwnFiles = (p: { ID: string; DESCRIPTION?: string }) =>
  p.ID === "library" || /\b(debrid|service) library\b/i.test(p.DESCRIPTION ?? "");

const quote = (s: string) => `'${s.replace(/[\\']/g, "\\$&")}'`;
const list = (words: string[]) => words.map(quote).join(", ");

const YEARS = Array.from({ length: 150 }, (_, i) => String(1900 + i));
/** What a film's name has before its part. "V" and "X" alone are titles and codecs more often than numbers. */
const PARTS = ["Part", "Pt", "Teil", "Chapter", "Kapitel", "Vol", "Volume"];
const NUMBERS = ["2", "3", "4", "5", "6", "7", "8", "9", "II", "III", "IV", "VI", "VII", "VIII", "IX", "Two", "Three"];
const COLLECTIONS = ["Collection", "Trilogy", "Trilogie", "Duology", "Quadrilogy", "Anthology", "Saga", "Pack", "Box"];

/**
 * The expressions for films of these add-ons:
 * - another year (more than one off) or another part: not listed
 * - "<title> <year>", the year at most one off: listed as every other stream
 * - the year, but not right after the title: listed last
 * - anything else, such as a name without a year: listed last too, and not at all when nothing else would be listed,
 *   because then a Jellyfin app would start it
 *
 * The ranked ones add no score. Each leaves its name on the streams it finds, for the later ones to read.
 */
export function ownFilms() {
  // Without the film's title and year (AIOStreams could not look it up) nothing is known about any of its files.
  const unknown = "year == 0 or title == ''";
  const mark = (name: string, expression: string) => ({
    expression: `/* ${name} */ ${expression}`,
    score: 0,
    enabled: true as const,
  });
  const exclude = (expression: string) => ({ expression, enabled: true as const });
  const marked = (...names: string[]) => `rseMatched(streams, ${list(names)})`;
  const own = marked("own film");
  const inFile = (words: string[]) => `keyword(${own}, 'filename', ${words.join(", ")})`;
  const inFolder = (from: string, words: string[]) => `keyword(${from}, 'folderName', ${words.join(", ")})`;

  const year = (off: number) => `join('', [year + ${off}])`;
  // "Title 2003", "Title.2003", "Title (2003", "Title [2003"
  const titled = [" ", " (", " ["].flatMap((sep) => [-1, 0, 1].map((o) => `join(${quote(sep)}, [title, year + ${o}])`));
  const around = Array.from({ length: 15 }, (_, i) => [year(i + 1), year(-i - 1)]).flat();
  // A title with a number or a year of its own: "Title 2" and "Title 2049" prove nothing against it.
  const has = (words: string[]) => words.map((w) => `indexOf(${quote(w)}, title) >= 0`).join(" or ");
  const numbered = has([..."123456789", " I", " V", " X", "Two", "Three", ...PARTS]);
  const parts = PARTS.flatMap((p) => NUMBERS.map((n) => quote(`${p} ${n}`)));
  const unclear = `negate(${marked("own: the year", "own: the film")}, ${own})`;

  return {
    ranked: [
      // library(): AIOStreams knows which streams are from an add-on for own files
      mark("own film", "queryType == 'movie' or queryType == 'anime.movie' ? library(streams) : []"),
      mark("own: a year", inFile(YEARS.map(quote))),
      // The folder counts when the file names no year ("Title.2003.1080p/grp-title.mkv") and it holds a single film.
      mark(
        "own: the folder",
        `${unknown} ? [] : negate(merge(${marked("own: a year")}, ${inFolder(own, [...COLLECTIONS.map(quote), ...around])}), ` +
          `${inFolder(own, [year(0)])})`,
      ),
      mark("own: the year", `${unknown} ? [] : merge(${inFile([year(0)])}, ${marked("own: the folder")})`),
      mark(
        "own: the film",
        `${unknown} ? [] : merge(${inFile(titled)}, ${inFolder(marked("own: the folder"), titled)})`,
      ),
    ],
    excluded: [
      exclude(
        `${unknown} or ${has(["19", "20"])} ? [] : negate(${inFile([-1, 0, 1].map(year))}, ${marked("own: a year")})`,
      ),
      exclude(
        `${unknown} or ${numbered} ? [] : ${inFile([...NUMBERS.map((n) => `join(' ', [title, ${quote(n)}])`), ...parts])}`,
      ),
      // passthrough: the last ones would be the first to go when there are more than 20 streams
      exclude(`pin(passthrough(negate(${marked("own: the film")}, ${own}), 'limit'), 'bottom')`),
      exclude(`count(negate(${unclear}, streams)) > 0 ? [] : ${unclear}`),
    ],
  };
}
