import { describe, expect, it } from "vitest";
import { languageList, versionDetail, versionLanguagesLine, versionLong } from "../player/src/features/item/labels.ts";
import {
  backTarget,
  MAX_TRIES,
  progressBody,
  resumeFits,
  resumeSeconds,
  subtitleSwitch,
  TICKS,
  versionsToTry,
} from "../player/src/features/player/session.ts";
import { translator } from "../player/src/i18n/translate.ts";
import { desktop, track, version } from "./player-web-fixtures.ts";

const sub = (index: number, url: string | null) => ({ ...track(index, "en", { isText: url !== null }), url });

describe("watch page decisions", () => {
  it("starts at the resume point unless asked to restart or nearly finished", () => {
    expect(resumeSeconds({ resumeTicks: 90 * TICKS, progress: 0.3 }, undefined)).toBe(90);
    expect(resumeSeconds({ resumeTicks: 90 * TICKS, progress: 0.3 }, true)).toBe(0);
    expect(resumeSeconds({ resumeTicks: 90 * TICKS, progress: 0.97 }, undefined)).toBe(0);
    expect(resumeSeconds({ resumeTicks: null, progress: null }, undefined)).toBe(0);
  });

  it("uses a resume point only in the version it is from, or one of about that length", () => {
    const min = (n: number) => n * 60 * TICKS;
    const item = { runtimeTicks: min(101), lastVersion: { id: "long", runtimeTicks: min(122) } };
    expect(resumeFits(item, "long", min(122))).toBe(true);
    expect(resumeFits(item, "other", min(120))).toBe(true);
    expect(resumeFits(item, "film", min(101))).toBe(false);
    expect(resumeFits(item, "unknown", null)).toBe(true);
    // the version is gone, its length is still known
    expect(resumeFits({ ...item, lastVersion: { id: null, runtimeTicks: min(122) } }, "film", min(101))).toBe(false);
    // nobody knows which version it was
    expect(resumeFits({ ...item, lastVersion: null }, "film", min(104))).toBe(true);
    expect(resumeFits({ ...item, lastVersion: null }, "long", min(122))).toBe(false);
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
