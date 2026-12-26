import { describe, expect, it } from "vitest";
import {
  type ChoiceInput,
  chooseVersion,
  forQuality,
  playOrder,
  rankVersions,
  smallerVersion,
} from "../player/src/features/player/choose-version.ts";
import { longEnough, nextSize, speedOf } from "../player/src/features/player/line.ts";
import { budget, capOf, FAST_LINE, lowerStep, readQuality, stepLabel } from "../player/src/features/player/quality.ts";
import { isBack, isTv } from "../player/src/features/player/remote.ts";
import { keepsTracks, sameSubtitle, TICKS } from "../player/src/features/player/session.ts";
import { translator } from "../player/src/i18n/translate.ts";
import { desktop, hdrDesktop, track, version } from "./player-web-fixtures.ts";

const M = 1_000_000;
const ids = (vs: { id: string }[]) => vs.map((v) => v.id);

describe("the line", () => {
  it("counts the second half of an answer: a connection starts slowly", () => {
    const samples = [
      { ms: 200, bytes: 100_000 },
      { ms: 300, bytes: 200_000 },
      { ms: 400, bytes: 400_000 },
    ];
    expect(speedOf(samples, 20)).toBe(16 * M);
  });

  it("counts the whole answer when the browser hands it over in one go", () => {
    expect(speedOf([{ ms: 0, bytes: 64_000 }], 256)).toBe(2 * M);
    expect(speedOf([], 20)).toBeNull();
    expect(speedOf([{ ms: 100, bytes: 0 }], 20)).toBeNull();
  });

  it("asks for more until an answer is long enough to tell", () => {
    expect(longEnough(300, 20)).toBe(true);
    expect(longEnough(20, 5)).toBe(false);
    // far away: 300 ms are three round trips, in which a fast line has not got going
    expect(longEnough(300, 100)).toBe(false);
  });
});

describe("how much to time next", () => {
  const KB = 1024;

  it("goes up in big steps on a fast line", () => {
    expect(nextSize(64 * KB, 40 * M)).toBe(512 * KB);
    expect(nextSize(512 * KB, 40 * M)).toBe(2048 * KB);
  });

  it("asks a slow line for what it takes half a second for, so that 'Play' does not wait for seconds", () => {
    expect(nextSize(64 * KB, 2 * M)).toBe(128 * KB);
    expect(nextSize(64 * KB, 5 * M)).toBe(312_500);
  });

  it("always asks for more, and never for more than there is", () => {
    expect(nextSize(64 * KB, null)).toBe(128 * KB);
    expect(nextSize(1500 * KB, 1 * M)).toBe(2048 * KB);
  });
});

describe("quality", () => {
  it("sets no limit on a fast line, or when nobody knows", () => {
    expect(budget(FAST_LINE)).toBeNull();
    expect(budget(900 * M)).toBeNull();
    expect(budget(null)).toBeNull();
  });

  it("leaves room on a slower one", () => {
    expect(budget(50 * M)).toBe(35 * M);
    expect(budget(3 * M)).toBe(2_100_000);
    expect(budget(100_000)).toBe(500_000);
  });

  it("a picked quality does not ask the line", () => {
    expect(capOf("original", 1 * M)).toBeNull();
    expect(capOf((4 * M) as never, 900 * M)).toBe(4 * M);
    expect(capOf("auto", 3 * M)).toBe(2_100_000);
  });

  it("reads what this device kept, and forgets a step that is gone", () => {
    expect(readQuality("original")).toBe("original");
    expect(readQuality("2000000")).toBe(2 * M);
    expect(readQuality("3000000")).toBe("auto");
    expect(readQuality(null)).toBe("auto");
  });

  it("says a step as picture and data rate", () => {
    expect(stepLabel(2 * M, translator("en"))).toBe("720p · 2 Mbit/s");
    expect(stepLabel(8 * M, translator("de"))).toBe("1080p · 8 Mbit/s");
  });

  it("'lower quality' goes to the best step the line carries, or else one below what is needed now", () => {
    expect(lowerStep(120 * M, 40 * M, null)).toBe(20 * M);
    expect(lowerStep(20 * M, 18 * M, null)).toBe(8 * M);
    expect(lowerStep(120 * M, 40 * M, 6 * M)).toBe(4 * M);
    // not even the lowest gets through with room to spare: still the best there is
    expect(lowerStep(4 * M, 4 * M, 1 * M)).toBe(1 * M);
    expect(lowerStep(1 * M, 1 * M, null)).toBeNull();
  });
});

describe("versions on a slow line", () => {
  const input: ChoiceInput = { prefer: ["de", "en"], originalLanguage: "en", caps: desktop };
  const uhd = version("2160", { height: 2160, bitrate: 24 * M, languages: ["en"] });
  const fhd = version("1080", { height: 1080, bitrate: 9 * M, languages: ["en"] });
  const small = version("1080s", { height: 1080, bitrate: 1.9 * M, languages: ["en"] });
  const hd = version("720", { height: 720, bitrate: 2 * M, languages: ["en"] });
  const bigHd = version("720b", { height: 720, bitrate: 5 * M, languages: ["en"] });
  const all = [uhd, fhd, bigHd, hd];

  it("changes nothing without a cap", () => {
    expect(ids(rankVersions(all, input))).toEqual(ids(rankVersions(all, { ...input, maxBitrate: null })));
    expect(chooseVersion(all, input)?.id).toBe("1080");
  });

  it("takes a ready file that gets through, by its data rate and not by its height", () => {
    expect(chooseVersion(all, { ...input, maxBitrate: 2.1 * M })?.id).toBe("720");
    expect(chooseVersion([...all, small], { ...input, maxBitrate: 2.1 * M })?.id).toBe("1080s");
    expect(chooseVersion(all, { ...input, maxBitrate: 5.6 * M })?.id).toBe("720b");
    expect(chooseVersion(all, { ...input, maxBitrate: 35 * M })?.id).toBe("1080");
    expect(chooseVersion(all, { ...input, caps: hdrDesktop, maxBitrate: 35 * M })?.id).toBe("2160");
  });

  it("puts the language before the data rate", () => {
    const german = version("de", { height: 1080, bitrate: 9 * M, languages: ["de"] });
    expect(chooseVersion([...all, german], { ...input, maxBitrate: 2.1 * M })?.id).toBe("de");
  });

  it("starts no other film for its data rate", () => {
    const other = version("other", { height: 720, bitrate: 1 * M, languages: ["de"], unsure: true });
    const order = ids(playOrder([other, uhd, fhd], undefined, { ...input, maxBitrate: 2.1 * M }));
    expect(order).not.toContain("other");
  });

  it("converts what is the least work when nothing gets through: no HDR, no 4K", () => {
    const hdr = version("hdr", { height: 1080, hdr: "HDR10", videoCodec: "hevc", bitrate: 8 * M, languages: ["en"] });
    expect(ids(rankVersions([hdr, uhd, fhd, bigHd], { ...input, maxBitrate: 1 * M }))).toEqual([
      "720b",
      "1080",
      "2160",
      "hdr",
    ]);
  });

  it("counts a file as ready only when this device decodes it", () => {
    const hevc = version("hevc", { height: 1080, videoCodec: "hevc", bitrate: 1.5 * M, languages: ["en"] });
    expect(chooseVersion([hevc, hd], { ...input, maxBitrate: 2.1 * M })?.id).toBe("720");
    // not looked into yet, but the name says it
    const named = version("named", { ...hevc, videoCodec: null, name: "HD 🎞️ HEVC" });
    expect(chooseVersion([{ ...named, id: "named" }, hd], { ...input, maxBitrate: 2.1 * M })?.id).toBe("720");
  });

  it("goes on with the version played last, unless one of the same length gets through (#100)", () => {
    const at = (v: typeof fhd, minutes: number) => ({ ...v, runtimeTicks: minutes * 60 * TICKS });
    const last = { id: "1080", runtimeTicks: 100 * 60 * TICKS };
    const slow = { ...input, runtimeTicks: 100 * 60 * TICKS, maxBitrate: 2.1 * M, last };
    expect(chooseVersion([at(fhd, 100), at(hd, 100)], slow as ChoiceInput)?.id).toBe("720");
    expect(chooseVersion([at(fhd, 100), at(hd, 112)], slow as ChoiceInput)?.id).toBe("1080");
    expect(chooseVersion([at(fhd, 100), hd], slow as ChoiceInput)?.id).toBe("1080");
  });
});

describe("another quality while a film runs", () => {
  const input: ChoiceInput = { prefer: ["en"], originalLanguage: "en", caps: desktop };
  const fhd = version("1080", { height: 1080, bitrate: 9 * M, languages: ["en", "de"] });
  const hd = version("720", { height: 720, bitrate: 2 * M, languages: ["en"] });
  const now = { versionId: "1080", audio: "en" };

  it("goes to a ready file, the running one behind it", () => {
    expect(ids(forQuality([fhd, hd], now, { ...input, maxBitrate: 2 * M }))).toEqual(["720", "1080"]);
  });

  it("stays with the running file when none is ready, for the server to convert", () => {
    expect(ids(forQuality([fhd, hd], now, { ...input, maxBitrate: 1 * M }))).toEqual(["1080"]);
  });

  it("stays with a file the user picked", () => {
    expect(ids(forQuality([fhd, hd], { ...now, picked: "1080" }, { ...input, maxBitrate: 2 * M }))).toEqual(["1080"]);
  });

  it("stays in the language that is on", () => {
    const german = { ...now, audio: "de" };
    expect(ids(forQuality([fhd, hd], german, { ...input, maxBitrate: 2 * M }))).toEqual(["1080"]);
  });

  it("goes back to the best file without a limit", () => {
    expect(ids(forQuality([fhd, hd], { versionId: "720", audio: "en" }, input))).toEqual(["1080", "720"]);
  });

  it("offers a ready smaller file to a server that cannot keep up, never another film or language", () => {
    expect(smallerVersion([fhd, hd], now, 4 * M, input)?.id).toBe("720");
    expect(smallerVersion([fhd, hd], now, 1 * M, input)).toBeUndefined();
    expect(smallerVersion([fhd, { ...hd, unsure: true }], now, 4 * M, input)).toBeUndefined();
    expect(smallerVersion([fhd, { ...hd, languages: ["fr"] }], now, 4 * M, input)).toBeUndefined();
    expect(smallerVersion([fhd, { ...hd, bitrate: null }], now, 4 * M, input)).toBeUndefined();
  });

  it("finds the subtitle that is on in the other file", () => {
    const subs = [
      track(3, "de"),
      track(4, "en", { isForced: true }),
      track(5, "en", { isText: false }),
      track(6, "en"),
    ];
    expect(sameSubtitle(subs, null)).toBe(-1);
    expect(sameSubtitle(subs, { language: "en", isForced: false, isText: true })).toBe(6);
    expect(sameSubtitle(subs, { language: "en", isForced: true, isText: true })).toBe(4);
    expect(sameSubtitle(subs, { language: "fr", isForced: false, isText: true })).toBeNull();
  });

  it("knows whether a file that was opened goes on in the same languages", () => {
    const play = {
      audio: [track(1, "en"), track(2, "de")],
      audioIndex: 1,
      subtitles: [{ ...track(6, "en"), url: null }],
      subtitleIndex: 6,
    };
    const subtitle = { language: "en", isForced: false, isText: true };
    expect(keepsTracks(play, { audio: "en", subtitle })).toBe(true);
    expect(keepsTracks(play, { audio: "de", subtitle })).toBe(false);
    expect(keepsTracks(play, { audio: "en", subtitle: null })).toBe(false);
  });
});

describe("a television's remote", () => {
  it("knows televisions and their Back key", () => {
    expect(isTv("Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 Chrome/108.0 Safari/537.36")).toBe(true);
    expect(isTv("Mozilla/5.0 (SMART-TV; LINUX; Tizen 7.0) AppleWebKit/537.36")).toBe(true);
    expect(isTv("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile")).toBe(false);
    expect(isBack({ key: "GoBack", keyCode: 461 })).toBe(true);
    expect(isBack({ key: "Unidentified", keyCode: 10009 })).toBe(true);
    expect(isBack({ key: "Backspace", keyCode: 8 })).toBe(false);
  });
});
