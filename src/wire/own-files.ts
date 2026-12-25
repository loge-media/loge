// Files that are in the user's debrid account already. The add-ons for them search the account by title, which also
// finds a sequel or a remake: "Play" then started part 2 of a film (2026-12-25). Every other add-on asks for the film
// itself, also when its file happens to be in the account.
//
// AIOStreams' own title and year matching is refused without a TMDB key, which Loge does not have. These stream
// expressions need none: AIOStreams always knows the film's English title and year. They only drop what is surely
// another film, and order the rest for Jellyfin's own apps, which start the first version. Whether Loge's player may
// start a file is decided in one place, src/player/film-match.ts: it knows the film's other names too and can normalise
// them. scripts/smoke-streams.ts runs both with the real AIOStreams.
import { FOUND_BY_TITLE, MAYBE_ANOTHER } from "../player/stream-names.ts";

/**
 * Is this add-on of AIOStreams' catalog one for the user's own files? Loge names no add-on, and the catalog has no field
 * for it, but its description says so ("Access your debrid library …", v2.36.0). The smoke test fails when that changes.
 */
export const isOwnFiles = (p: { ID: string; DESCRIPTION?: string }) =>
  p.ID === "library" || /\b(debrid|service) library\b/i.test(p.DESCRIPTION ?? "");

/** The mark on every stream of a film from these add-ons. */
const OWN = "own film";
/** … and on those that may be another one. */
const UNCLEAR = "own: unclear";

const quote = (s: string) => `'${s.replace(/[\\']/g, "\\$&")}'`;
const list = (words: string[]) => words.map(quote).join(", ");

/**
 * The streams of these add-ons, by the names they have in the config. Not library(): that also finds the streams of any
 * other add-on whose file is in the account, such as the film after it was played once.
 */
export const fromAddons = (names: string[]) => `addon(streams, ${list(names)})`;

const YEARS = Array.from({ length: 150 }, (_, i) => String(1900 + i));
/** What a film's name has before its part. */
const PARTS = ["Part", "Pt", "Teil", "Chapter", "Kapitel", "Vol", "Volume"];
const FIRST = ["1", "I", "One"];
/** "X" is left out: it is a title more often than a ten. */
const LATER = [
  ["2", "II", "Two"],
  ["3", "III", "Three"],
  ["4", "IV", "Four"],
  ["5", "V", "Five"],
  ["6", "VI", "Six"],
  ["7", "VII", "Seven"],
  ["8", "VIII", "Eight"],
  ["9", "IX", "Nine"],
];
const COLLECTIONS = ["Collection", "Trilogy", "Trilogie", "Duology", "Quadrilogy", "Anthology", "Saga", "Pack", "Box"];
/** A new cut often has its own year in the name instead of the film's. */
const CUTS = [
  "Directors Cut",
  "Director's Cut",
  "DC",
  "Final Cut",
  "Extended",
  "Unrated",
  "Uncut",
  "Remastered",
  "Redux",
];

/**
 * The expressions for films of these add-ons:
 * - another year (more than one off) or another part: not listed
 * - "<title> <year>", the year at most one off: listed as every other stream
 * - the year, but not right after the title, or one off in a name without the title (a translation): listed last
 * - anything else, such as a name without a year, or another part with the film's year: listed last too, and not at all
 *   when nothing else would be listed, because then a Jellyfin app would start it
 *
 * The ranked ones add no score. Each leaves its name on the streams it finds, for the later ones to read.
 */
export function ownFilms(names: string[]) {
  // Without the film's title and year (AIOStreams could not look it up) nothing is known about any of its files.
  const unknown = "year == 0 or title == ''";
  const mark = (name: string, expression: string) => ({
    expression: `/* ${name} */ ${expression}`,
    score: 0,
    enabled: true as const,
  });
  const exclude = (expression: string) => ({ expression, enabled: true as const });
  const marked = (...marks: string[]) => `rseMatched(streams, ${list(marks)})`;
  const own = marked(OWN);
  const inFile = (words: string[]) => `keyword(${own}, 'filename', ${words.join(", ")})`;
  const inFolder = (from: string, words: string[]) => `keyword(${from}, 'folderName', ${words.join(", ")})`;

  const year = (off: number) => `join('', [year + ${off}])`;
  // "Title 2003", "Title.2003", "Title (2003", "Title [2003"
  const titled = [" ", " (", " ["].flatMap((sep) => [-1, 0, 1].map((o) => `join(${quote(sep)}, [title, year + ${o}])`));
  const around = Array.from({ length: 15 }, (_, i) => [year(i + 1), year(-i - 1)]).flat();
  // A title with a number or a year of its own: "Title 2" and "Title 2049" prove nothing against it.
  const has = (words: string[]) => words.map((w) => `indexOf(${quote(w)}, title) >= 0`).join(" or ");
  // as a word of its own: "V" is in "Vol", and "4" in "1984"
  const hasWord = (words: string[]) =>
    words
      .flatMap((w) => [`${w} `, `${w}:`].map((x) => `indexOf(${quote(` ${x}`)}, join('', [' ', title, ' '])) >= 0`))
      .join(" or ");
  const part = (numbers: string[]) => PARTS.flatMap((p) => numbers.map((n) => quote(`${p} ${n}`)));
  const without = (a: string, b: string) => `negate(${b}, ${a})`;
  const another = marked("own: another part");
  const unclear = without(own, without(marked("own: the year", "own: the film", "own: translated"), another));

  return {
    ranked: [
      mark(OWN, `queryType == 'movie' or queryType == 'anime.movie' ? ${fromAddons(names)} : []`),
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
      // A title with a colon is often shortened in names, so one without it may as well be the next film of the series.
      mark(
        "own: translated",
        `${unknown} or ${has([":"])} ? [] : negate(${inFile(["title"])}, ${inFile([year(-1), year(1)])})`,
      ),
      // "Title 2", "Part II", "2 2004"
      ...LATER.map((n) =>
        mark(
          "own: another part",
          `${unknown} or ${hasWord(n)} ? [] : ` +
            inFile([
              ...n.map((x) => `join(' ', [title, ${quote(x)}])`),
              ...part(n),
              // not spelt out: "Seven 1995"
              ...n.slice(0, 2).flatMap((x) => [-1, 0, 1].map((o) => `join(' ', [${quote(x)}, year + ${o}])`)),
            ]),
        ),
      ),
      // The first part, for a film that is the second to fourth; an expression has room for no more.
      mark(
        "own: another part",
        `(${hasWord(LATER.slice(0, 3).flat())}) and not (${hasWord(FIRST)}) ? ${inFile(part(FIRST))} : []`,
      ),
      mark(UNCLEAR, unclear),
    ],
    excluded: [
      exclude(
        `${unknown} or ${has(["19", "20"])} ? [] : ` +
          `negate(${inFile([...[-1, 0, 1].map(year), ...CUTS.map((c) => `join(' ', [title, ${quote(c)}])`)])}, ${marked("own: a year")})`,
      ),
      exclude(without(another, marked("own: the year"))),
      // passthrough: the last ones would be the first to go when there are more than 20 streams
      exclude(`pin(passthrough(${without(own, without(marked("own: the film"), another))}, 'limit'), 'bottom')`),
      exclude(`count(negate(${marked(UNCLEAR)}, streams)) > 0 ? [] : ${marked(UNCLEAR)}`),
    ],
  };
}

/**
 * How a stream reads: AIOStreams' format "prism" (v2.36.0) with two changes.
 * - A file from an add-on for own files says which film it was found for, and whether it may be another one. The player
 *   can tell it from the others by that, and knows the English title too.
 * - "In your account" instead of "Library": in Jellyfin that is something else. It also tells the player that a stream
 *   is not from before this format.
 */
export const FORMAT = {
  id: "custom",
  definitions: {
    custom: {
      name: `{stream.resolution::exists["{stream.resolution::replace('2160p', '🔥4K UHD')::replace('1440p','✨ QHD')::replace('1080p','🚀 FHD')::replace('720p','💿 HD')::replace('576p','💩 Low Quality')::replace('480p','💩 Low Quality')::replace('360p','💩 Low Quality')::replace('240p','💩 Low Quality')::replace('144p','💩 Low Quality')}"||"💩 Unknown"]}`,
      description: `{?🎬 {stream.title::title} ?}{?({stream.year}) ?}{?🍂 {stream.formattedSeasons} ?}{?🎞️ {stream.formattedEpisodes}?}{stream.seadexBest["🎚️ Best "||""]}{stream.seadex::and::stream.seadexBest::isfalse["🎚️ Alternative"||""]}{stream.rseMatched::exists::and::stream.seadex::isfalse::and::stream.rseMatched::string::~T1::or::stream.rseMatched::string::~T2::or::stream.rseMatched::string::~T3::or::stream.rseMatched::string::~T4::or::stream.rseMatched::string::~T5::or::stream.rseMatched::string::~T6::or::stream.rseMatched::string::~T7::or::stream.rseMatched::string::~T8[" 🎚️ {stream.rseMatched::first}"||""]}{stream.regexMatched::exists::and::stream.rseMatched::exists::isfalse::and::stream.seadex::isfalse["🎚️ {stream.regexMatched} "||""]}
{?🎥 {stream.quality} ?}{?📺 {stream.visualTags::join(' | ')} ?}{?🎞️ {stream.encode} ?}{stream.duration::>0["⏱️ {stream.duration::time} "||""]}{stream.editions::exists["🏆 {stream.editions::join(' | ')} "||""]}
{?🎧 {stream.audioTags::join(' | ')} ?}{?🔊 {stream.audioChannels::join(' | ')} ?}{stream.languages::exists["🗣️ {stream.languageEmojis::join(' / ')}"||""]}{stream.subtitles::exists["📝 {stream.subtitleEmojis::join(' / ')}"||""]}
{stream.size::>0["📦 {stream.size::sbytes} "||""]}{stream.folderSize::>0["/ {stream.folderSize::sbytes} "||""]}{stream.bitrate::>0["📊 {stream.bitrate::sbitrate} "||""]}{service.cached::isfalse::or::stream.type::=p2p::and::stream.seeders::>0["🌱 {stream.seeders} "||""]}{stream.type::=usenet::and::stream.age::exists["📅 {stream.age} "||""]}
{?🏷️ {stream.releaseGroup} ?}{?📡 {stream.indexer} ?}{?🎭 {stream.network}?}
{service.cached["⚡Ready "||"❌ Not Ready "]}{service.id::exists["({service.shortName}) "||""]}{stream.library["📌 In your account "||""]}{stream.type::=Usenet["📰 Usenet "||""]}{stream.type::=p2p["⚠️ P2P "||""]}{stream.type::=http["💻 Web Link "||""]}{stream.type::=youtube["▶️ Youtube "||""]}{stream.type::=live["📺 Live "||""]}{stream.proxied["🔒 Proxied "||""]}{stream.private["🔑 Private "||""]}🔍{addon.name} 
{?ℹ️ {stream.message}?}
{stream.rseMatched::string::~${OWN}["${FOUND_BY_TITLE} {metadata.title}"||""]}{stream.rseMatched::string::~${UNCLEAR}["
${MAYBE_ANOTHER}"||""]}
`,
    },
  },
};
