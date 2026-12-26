import { describe, expect, it } from "vitest";
import {
  pickAudio,
  pickSubtitle,
  pickTracks,
  resolvePrefer,
  withDeviceChoice,
} from "../player/src/features/player/language.ts";
import { suggestSubtitle } from "../src/player/track-choice.ts";
import { track, version } from "./player-web-fixtures.ts";

// A local file with English (original, default) and German audio, and subtitles in both plus forced English.
const twoLanguages = version("a1", {
  origin: "local",
  audio: [
    track(1, "en", { isDefault: true, isText: false }),
    track(2, "de", { isText: false, codec: "ac3", channels: 6 }),
  ],
  subtitles: [track(3, "en"), track(4, "de"), track(5, "en", { isForced: true })],
});

// A Japanese original with English and German text subtitles.
const japanese = version("j1", {
  origin: "local",
  audio: [track(1, "ja", { isDefault: true, isText: false })],
  subtitles: [track(2, "de"), track(3, "en"), track(4, "ja", { isForced: true })],
});

describe("the subtitle a download offers first", () => {
  it("is the household's language, a text one before an image, never a forced one before a whole one", () => {
    const image = track(6, "de", { isText: false });
    expect(suggestSubtitle([track(3, "en"), image, track(4, "de")], ["original", "de"])).toBe(4);
    expect(suggestSubtitle([track(3, "en"), image], ["original", "de"])).toBe(6);
    expect(suggestSubtitle([track(5, "de", { isForced: true }), track(3, "fr")], ["de"])).toBe(3);
    expect(suggestSubtitle([track(5, "de", { isForced: true })], ["de"])).toBe(5);
    expect(suggestSubtitle([], ["de"])).toBeNull();
  });
});

describe("audio language", () => {
  it("[de, en] starts a title with both languages in German", () => {
    const pick = pickTracks(twoLanguages, ["de", "en"], "en");
    expect(pick.audioIndex).toBe(2);
    expect(pick.subtitleIndex).toBe(-1);
  });

  it("[original, en] starts it in the original", () => {
    const pick = pickTracks(twoLanguages, ["original", "en"], "en");
    expect(pick.audioIndex).toBe(1);
    // English audio is a language the household listed: no subtitles, but the forced track for the English audio.
    expect(pick.subtitleIndex).toBe(5);
  });

  it("[en, de] on a title that has only German audio takes German and needs no subtitles", () => {
    const german = version("g1", { audio: [track(1, "de", { isText: false })], subtitles: [track(2, "en")] });
    expect(pickTracks(german, ["en", "de"], "de")).toEqual({ audioIndex: 1, subtitleIndex: -1 });
  });

  it("'original' with an unknown original language falls to the next listed language", () => {
    expect(resolvePrefer(["original", "de", "en"], null)).toEqual(["de", "en"]);
    expect(pickAudio(twoLanguages.audio, resolvePrefer(["original", "de"], null))).toBe(2);
  });

  it("keeps the version's default when no listed language is there", () => {
    expect(pickAudio(japanese.audio, resolvePrefer(["de", "en"], "ja"))).toBeNull();
  });

  it("skips a commentary track in the preferred language", () => {
    const audio = [
      track(1, "en", { title: "Director's commentary", isText: false }),
      track(2, "en", { isText: false }),
    ];
    expect(pickAudio(audio, ["en"])).toBe(2);
  });
});

describe("subtitles", () => {
  it("an original the household doesn't read gets the first listed language with a text track", () => {
    expect(pickTracks(japanese, ["original", "en", "de"], "ja")).toEqual({ audioIndex: 1, subtitleIndex: 3 });
    expect(pickTracks(japanese, ["de", "en"], "ja")).toEqual({ audioIndex: null, subtitleIndex: 2 });
  });

  it("never picks an image track by itself", () => {
    const subs = [track(2, "en", { isText: false })];
    expect(pickSubtitle([track(1, "ja", { isText: false })], subs, 1, ["en"])).toBe(-1);
  });

  it("follows the chosen audio, not the default one", () => {
    expect(pickSubtitle(twoLanguages.audio, twoLanguages.subtitles, 2, ["de", "en"])).toBe(-1);
    expect(pickSubtitle(twoLanguages.audio, twoLanguages.subtitles, 1, ["de"])).toBe(4);
  });
});

describe("this device's choice", () => {
  it("goes first and is not repeated", () => {
    expect(withDeviceChoice(["original", "en", "de"], "de")).toEqual(["de", "original", "en"]);
    expect(withDeviceChoice(["en", "de"], null)).toEqual(["en", "de"]);
    expect(withDeviceChoice(["en"], "original")).toEqual(["original", "en"]);
  });
});
