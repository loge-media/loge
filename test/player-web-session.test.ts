import { describe, expect, it } from "vitest";
import { languageList, versionDetail, versionLanguagesLine, versionLong } from "../player/src/features/item/labels.ts";
import {
  backTarget,
  justBegun,
  MAX_TRIES,
  progressBody,
  resumeSeconds,
  resumeSpot,
  type Spot,
  secondsFor,
  subtitleSwitch,
  TICKS,
  versionsToTry,
} from "../player/src/features/player/session.ts";
import { translator } from "../player/src/i18n/translate.ts";
import { isClip, sameLength } from "../src/player/runtime.ts";
import { desktop, track, version } from "./player-web-fixtures.ts";

const sub = (index: number, url: string | null) => ({ ...track(index, "en", { isText: url !== null }), url });

describe("watch page decisions", () => {
  it("starts at the resume point unless asked to restart or nearly finished", () => {
    expect(resumeSeconds({ resumeTicks: 90 * TICKS, progress: 0.3 }, undefined)).toBe(90);
    expect(resumeSeconds({ resumeTicks: 90 * TICKS, progress: 0.3 }, true)).toBe(0);
    expect(resumeSeconds({ resumeTicks: 90 * TICKS, progress: 0.97 }, undefined)).toBe(0);
    expect(resumeSeconds({ resumeTicks: null, progress: null }, undefined)).toBe(0);
  });

  const min = (n: number) => n * 60 * TICKS;

  it("uses a resume point only in the version it is from, or one of about that length", () => {
    const film = { runtimeTicks: min(101), resumeTicks: 90 * TICKS, progress: 0.3 };
    const from = (lastVersion: { id: string | null; runtimeTicks: number | null } | null, id: string, ticks: unknown) =>
      secondsFor({ versionId: id, runtimeTicks: ticks as number | null }, resumeSpot({ ...film, lastVersion }, false), [
        resumeSpot({ ...film, lastVersion }, false),
      ]);
    const long = { id: "long", runtimeTicks: min(122) };
    expect(from(long, "long", min(122))).toBe(90);
    expect(from(long, "other", min(120))).toBe(90);
    expect(from(long, "film", min(101))).toBe(0);
    expect(from(long, "unknown", null)).toBe(90);
    // the very version, though its length was not known when it was played
    expect(from({ id: "long", runtimeTicks: null }, "long", min(122))).toBe(90);
    // the version is gone, its length is still known
    expect(from({ id: null, runtimeTicks: min(122) }, "film", min(101))).toBe(0);
    // nobody knows which version it was
    expect(from(null, "film", min(104))).toBe(90);
    expect(from(null, "long", min(122))).toBe(0);
    expect(resumeSpot({ ...film, lastVersion: long }, true).seconds).toBe(0);
  });

  it("goes back to where a version was left after one of another length", () => {
    const spot = (versionId: string, m: number | null, seconds: number): Spot => ({
      versionId,
      runtimeTicks: m && min(m),
      seconds,
    });
    const film = spot("film", 101, 302);
    // about as long, the same file (another audio track), or nobody knows: it goes on where it is
    expect(secondsFor(spot("film2", 103, 0), film, [])).toBe(302);
    expect(secondsFor(spot("film", 101, 0), film, [spot("film", 101, 20)])).toBe(302);
    expect(secondsFor(spot("unknown", null, 0), film, [])).toBe(302);
    expect(secondsFor(spot("film", 122, 0), film, [])).toBe(302); // Jellyfin corrected its length
    // another length, never seen: from the beginning
    expect(secondsFor(spot("long", 122, 0), film, [])).toBe(0);
    // and back, also to another file of the film's length; the latest place counts
    const long = spot("long", 122, 40);
    expect(secondsFor(spot("film", 101, 0), long, [spot("film", 101, 90), film])).toBe(302);
    expect(secondsFor(spot("film2", 103, 0), long, [film])).toBe(302);
    // the version itself before another one of its length
    expect(secondsFor(spot("film", 101, 0), long, [film, spot("film2", 103, 500)])).toBe(302);
  });

  it("keeps quiet about a file of another length that has only just begun", () => {
    expect(justBegun(true, 4 * 60, min(101))).toBe(true); // Jellyfin would drop the position it has
    expect(justBegun(true, 6 * 60, min(101))).toBe(false);
    expect(justBegun(false, 4 * 60, min(101))).toBe(false);
    expect(justBegun(true, 4 * 60, null)).toBe(false);
  });

  it("takes lengths within a tenth, at least 3 minutes, for the same cut", () => {
    expect(sameLength(min(24.5), min(22))).toBe(true); // 11 %
    expect(sameLength(min(26), min(22))).toBe(false);
    expect(sameLength(min(110), min(101))).toBe(true);
    expect(sameLength(min(113), min(101))).toBe(false);
  });

  it("takes only a file under 10 minutes for a clip: an episode's length in Jellyfin can be wrong", () => {
    expect(isClip(min(2), min(101))).toBe(true);
    expect(isClip(min(9), min(22))).toBe(true);
    expect(isClip(min(22), min(45))).toBe(false);
    expect(isClip(min(42), min(90))).toBe(false);
    expect(isClip(min(8), min(12))).toBe(false); // a short film
    expect(isClip(null, min(101))).toBe(false);
  });

  it("falls back across versions only on the first start; an explicit switch asks for exactly one", () => {
    const versions = ["a", "b", "c", "d"].map((id) => version(id, { languages: ["en"] }));
    const input = { prefer: ["en"], originalLanguage: null, caps: desktop };
    expect(versionsToTry(versions, "b", input, false).map((v) => v.id)).toEqual(["b", "a", "c"]);
    expect(versionsToTry(versions, "b", input, false)).toHaveLength(MAX_TRIES);
    expect(versionsToTry(versions, "c", input, true).map((v) => v.id)).toEqual(["c"]);
    expect(versionsToTry(versions, "gone", input, true)).toEqual([]);
  });

  it("switches text subtitles by toggling tracks, and needs a new stream for image ones", () => {
    const play = { subtitleIndex: -1, subtitles: [sub(3, "/jf/a.vtt"), sub(4, null), sub(5, "/jf/b.vtt")] };
    expect(subtitleSwitch(play, -1, 3)).toBe("track");
    expect(subtitleSwitch(play, 3, 5)).toBe("track");
    expect(subtitleSwitch(play, 3, -1)).toBe("track");
    expect(subtitleSwitch(play, 3, 3)).toBe("none");
    expect(subtitleSwitch(play, 3, 4)).toBe("restart");
    // A text track the stream was opened with is a <track> as well.
    expect(subtitleSwitch({ ...play, subtitleIndex: 3 }, 3, 5)).toBe("track");
  });

  it("leaves a burned-in image subtitle only with a new stream", () => {
    const play = { subtitleIndex: 4, subtitles: [sub(3, "/jf/a.vtt"), sub(4, null)] };
    expect(subtitleSwitch(play, 4, 3)).toBe("restart");
    expect(subtitleSwitch(play, 4, -1)).toBe("restart");
    expect(subtitleSwitch(play, 4, 4)).toBe("none");
  });

  it("reports the subtitle on screen and a whole, non-negative position", () => {
    const play = { mediaSourceId: "m", playSessionId: "p", method: "DirectPlay" as const, audioIndex: 2 };
    expect(progressBody("stop", play, 12.34567, true, 3)).toEqual({
      event: "stop",
      mediaSourceId: "m",
      playSessionId: "p",
      positionTicks: 123_456_700,
      isPaused: true,
      method: "DirectPlay",
      audioIndex: 2,
      subtitleIndex: 3,
    });
    expect(progressBody("progress", play, -1, false, -1).positionTicks).toBe(0);
    expect(progressBody("stop", play, 1, false, -1, true).silent).toBe(true);
  });

  it("goes back in the app when it navigated here, else to the title's page", () => {
    expect(backTarget(true, "x")).toEqual({ kind: "history" });
    expect(backTarget(false, "x")).toEqual({ kind: "item", id: "x" });
  });
});

describe("version labels", () => {
  const en = translator("en");
  const de = translator("de");
  const v = version("v", {
    origin: "local",
    audio: [track(1, "de"), track(2, "en"), track(3, "de")],
    subtitles: [track(4, "en"), track(5, null)],
  });

  it("name the audio and subtitle languages in the app's language", () => {
    expect(languageList(["de", "EN", null, "de"], "en")).toBe("German, English");
    expect(languageList([], "en")).toBeNull();
    expect(versionLanguagesLine(v, en)).toBe("Audio: German, English · Subtitles: English");
    expect(versionLanguagesLine(v, de)).toBe("Ton: Deutsch, Englisch · Untertitel: Englisch");
    expect(versionLong(v, en)).toBe("Library · 1080p · German, English");
  });

  it("use the stream's languages from its name while its tracks are unknown, and the name without any", () => {
    expect(versionLanguagesLine(version("s", { languages: ["fr"] }), en)).toBe("Audio: French");
    expect(versionLanguagesLine(version("s", { name: "WEB 1080p" }), en)).toBeNull();
    expect(versionDetail(version("s", { name: "WEB 1080p" }), en)).toBe("WEB 1080p");
  });

  it("fall back to the code when the browser does not know a language", () => {
    expect(languageList(["qaa-invalid-!"], "en")).toBe("QAA-INVALID-!");
  });
});
