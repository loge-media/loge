// Audio and subtitles picked before the start (docs/player.md §2.8): what the title's page offers and what "Play" asks for.
import { describe, expect, it } from "vitest";
import { chooseVersion, playOrder } from "../player/src/features/player/choose-version.ts";
import {
  afterAudioSwitch,
  afterSubtitleSwitch,
  afterVersion,
  offerAudio,
  offerSubtitles,
  preferFor,
  type StartInput,
  startAudio,
  startSubtitle,
  type TitleChoice,
  withAudio,
  withSubtitle,
} from "../player/src/features/player/start-tracks.ts";
import { MAX_TITLES, putChoice, readChoices, titleOf } from "../player/src/features/player/title-choice.ts";
import { desktop, track, version } from "./player-web-fixtures.ts";

const audio = (index: number, language: string | null, extra = {}) =>
  track(index, language, { isText: false, ...extra });

/** German (default), English and Japanese, a commentary in French; German, English, forced German and French images. */
const file = version("a", {
  origin: "local",
  audio: [
    audio(1, "de", { isDefault: true }),
    audio(2, "en"),
    audio(3, "ja"),
    audio(4, "fr", { title: "Commentary by the crew" }),
  ],
  subtitles: [track(5, "de"), track(6, "en"), track(7, "de", { isForced: true }), track(8, "fr", { isText: false })],
  languages: ["de", "en", "ja", "fr"],
});
const input = (choice: TitleChoice = {}, prefer = ["de"], originalLanguage: string | null = "ja"): StartInput => ({
  prefer,
  originalLanguage,
  choice,
});
const ranking = { caps: desktop, runtimeTicks: null, last: null };
const starts = (i: StartInput, v = file) => {
  const index = startAudio(v.audio, i);
  return [index, startSubtitle(v, index, i)];
};

describe("what a title starts with", () => {
  it("follows the rules without a pick, and the pick before them", () => {
    expect(starts(input())).toEqual([1, 7]);
    // Japanese is not read here: the rules add German subtitles, unless none were picked.
    expect(starts(input({ audio: "ja" }))).toEqual([3, 5]);
    expect(starts(input({ audio: "ja", subtitle: null }))).toEqual([3, -1]);
    expect(starts(input({ subtitle: { language: "en", isForced: false } }))).toEqual([1, 6]);
    expect(starts(input({ subtitle: { language: "fr", isForced: false } }))).toEqual([1, 8]);
  });

  it("falls back to the rules in a file that has not got the pick, such as the next episode", () => {
    const next = version("b", { audio: [audio(1, "de"), audio(2, "ko")], subtitles: [track(3, "ko")] });
    expect(starts(input({ audio: "en", subtitle: { language: "fr", isForced: false } }), next)).toEqual([1, -1]);
  });

  it("goes on in what is on when only the version changes, whatever was picked", () => {
    const keep = { audio: "en", subtitle: null };
    expect(starts({ ...input({ audio: "ja", subtitle: { language: "de", isForced: false } }), keep })).toEqual([2, -1]);
  });
});

describe("the version for a picked language", () => {
  const german = version("german", { origin: "local", audio: [audio(1, "de")], languages: ["de"], runtimeTicks: 6e10 });
  const english = version("english", { languages: ["en"], height: 720 });
  const same = version("same", { languages: ["en"], height: 480, runtimeTicks: 6e10 });
  const maybe = version("maybe", { languages: ["it"], unsure: true });
  const unnamed = version("unnamed", { height: 2160 });
  const all = [german, english, same, maybe, unnamed];
  const pick = (language: string | undefined, last: { id: string; runtimeTicks: number | null } | null = null) => ({
    ...ranking,
    prefer: preferFor(["de"], language ? { audio: language } : {}),
    originalLanguage: null,
    last,
    picked: language,
  });

  it("has it, also when another one was watched last: the same length first", () => {
    expect(chooseVersion(all, pick(undefined))?.id).toBe("german");
    expect(chooseVersion(all, pick("en"))?.id).toBe("english");
    const last = { id: "german", runtimeTicks: 6e10 };
    expect(chooseVersion(all, pick(undefined, last))?.id).toBe("german");
    expect(chooseVersion(all, pick("en", last))?.id).toBe("same");
    expect(chooseVersion([german, english], pick("en", last))?.id).toBe("english");
  });

  it("stays the last one when none has the language, or when that one names none", () => {
    expect(chooseVersion(all, pick("ko", { id: "german", runtimeTicks: 6e10 }))?.id).toBe("german");
    expect(chooseVersion(all, pick("en", { id: "unnamed", runtimeTicks: null }))?.id).toBe("unnamed");
  });

  it("a version picked by hand wins", () => {
    expect(playOrder(all, "german", pick("en"))[0]?.id).toBe("german");
  });

  it("is named for each language that only another version has, never one that may be another film", () => {
    const offer = offerAudio(german, all, input({}, ["de"], null), ranking);
    expect(offer).toMatchObject({ source: "tracks", current: "de", here: ["de"] });
    expect(offer.elsewhere.map((x) => [x.language, x.version.id])).toEqual([["en", "english"]]);
  });
});

describe("what the page offers", () => {
  it("is what the file has, without the language of a commentary, and with images marked", () => {
    expect(offerAudio(file, [file], input(), ranking)).toEqual({
      source: "tracks",
      current: "de",
      here: ["de", "en", "ja"],
      elsewhere: [],
    });
    const offer = offerSubtitles(file, input());
    expect(offer.known).toBe(true);
    expect(offer.current).toMatchObject({ language: "de", isForced: true });
    expect(offer.options.map((o) => [o.language, o.isForced, o.burnIn])).toEqual([
      ["de", false, false],
      ["en", false, false],
      ["de", true, false],
      ["fr", false, true],
    ]);
    expect(offerSubtitles(file, input({ subtitle: null })).current).toBeNull();
  });

  it("is what the name says for a stream nobody has opened, and says so", () => {
    const named = version("n", { languages: ["en", "fr"] });
    expect(offerAudio(named, [named], input({}, ["de", "fr"], null), ranking)).toMatchObject({
      source: "name",
      current: "fr",
      here: ["en", "fr"],
    });
    // none of them is wanted: which one the file starts with is not known
    expect(offerAudio(named, [named], input({}, ["de"], null), ranking).current).toBeNull();
    expect(offerSubtitles(named, input())).toMatchObject({ known: false, current: "auto" });
  });

  it("is only wishes when nothing is known: the household's languages and what was picked", () => {
    const bare = version("x");
    const wishes = input(
      { audio: "it", subtitle: { language: "it", isForced: false } },
      ["original", "de", "en"],
      null,
    );
    expect(offerAudio(bare, [bare], wishes, ranking)).toMatchObject({
      source: "nobody",
      current: "it",
      here: ["it", "de", "en"],
    });
    const offer = offerSubtitles(bare, wishes);
    expect(offer.known).toBe(false);
    expect(offer.options.map((o) => o.language)).toEqual(["de", "en", "it"]);
  });

  it("a wish for forced subtitles leaves the whole ones to pick", () => {
    const offer = offerSubtitles(version("x"), input({ subtitle: { language: "de", isForced: true } }));
    expect(offer.options.map((o) => [o.language, o.isForced])).toEqual([
      ["de", false],
      ["de", true],
    ]);
  });

  it("a commentary makes no version one in its language", () => {
    const talk = version("talk", {
      audio: [audio(1, "en"), audio(2, "fr", { title: "Commentary" })],
      languages: ["en", "fr"],
      height: 2160,
    });
    const dub = version("dub", { audio: [audio(1, "fr")], languages: ["fr"], height: 720 });
    const offer = (all: (typeof talk)[]) => offerAudio(talk, all, input({}, ["en"], null), ranking).elsewhere;
    expect(offer([talk, dub]).map((x) => [x.language, x.version.id])).toEqual([["fr", "dub"]]);
    expect(offer([talk])).toEqual([]);
  });

  it("a pick the file has not got is not shown as if it were there", () => {
    const only = version("o", { audio: [audio(1, "de")], subtitles: [], languages: ["de"] });
    const wish = input({ audio: "en", subtitle: { language: "en", isForced: false } });
    expect(offerAudio(only, [only], wish, ranking)).toMatchObject({ current: "de", here: ["de"] });
    expect(offerSubtitles(only, wish)).toEqual({ known: true, current: null, options: [] });
  });
});

describe("keeping a pick", () => {
  it("forgets one that is what starts anyway", () => {
    expect(withAudio({ audio: "en", subtitle: null }, "de", "de")).toEqual({ subtitle: null });
    expect(withAudio({}, "en", "de")).toEqual({ audio: "en" });
    expect(withSubtitle({ audio: "en", subtitle: null }, { language: "de", isForced: false }, null)).toEqual({
      audio: "en",
      subtitle: { language: "de", isForced: false },
    });
    expect(withSubtitle({ audio: "en", subtitle: null }, null, null)).toEqual({ audio: "en" });
  });

  it("takes over a switch in the film, but not to a track its language does not lead to again", () => {
    expect(afterAudioSwitch(file.audio, 2, input())).toEqual({ audio: "en" });
    expect(afterAudioSwitch(file.audio, 1, input({ audio: "en" }))).toEqual({});
    expect(afterAudioSwitch(file.audio, 4, input({ audio: "en" }))).toEqual({ audio: "en" });
    expect(afterSubtitleSwitch(file, 1, 6, input())).toEqual({ subtitle: { language: "en", isForced: false } });
    expect(afterSubtitleSwitch(file, 1, -1, input())).toEqual({ subtitle: null });
    expect(afterSubtitleSwitch(file, 1, 7, input({ subtitle: null }))).toEqual({});
    const two = { ...file, subtitles: [...file.subtitles, track(9, "en", { title: "SDH" })] };
    expect(afterSubtitleSwitch(two, 1, 9, input())).toEqual({});
  });

  it("gives up a language that a version taken by hand lacks, unless nobody knows its languages", () => {
    expect(afterVersion({ audio: "en", subtitle: null }, ["de"])).toEqual({ subtitle: null });
    expect(afterVersion({ audio: "en" }, ["de", "en"])).toEqual({ audio: "en" });
    expect(afterVersion({ audio: "en" }, [])).toEqual({ audio: "en" });
  });

  it("is one for all episodes of a series, and one per film", () => {
    expect(titleOf({ id: "e1", kind: "Episode", seriesId: "s" })).toBe("s");
    expect(titleOf({ id: "s", kind: "Series", seriesId: null })).toBe("s");
    expect(titleOf({ id: "f", kind: "Movie", seriesId: null })).toBe("f");
  });

  it("keeps the newest, drops empty ones and survives a broken storage", () => {
    let all = {};
    for (let i = 0; i <= MAX_TITLES; i++) all = putChoice(all, `t${i}`, { audio: "en" });
    expect(Object.keys(all)).toHaveLength(MAX_TITLES);
    expect(all).not.toHaveProperty("t0");
    expect(putChoice({ a: { audio: "en" } }, "a", {})).toEqual({});
    expect(readChoices("{oops")).toEqual({});
    expect(readChoices("null")).toEqual({});
    expect(readChoices('{"a":{"audio":"<b>","subtitle":{"language":"en"}},"b":null,"c":{"subtitle":null}}')).toEqual({
      a: { subtitle: { language: "en", isForced: false } },
      b: {},
      c: { subtitle: null },
    });
  });
});
