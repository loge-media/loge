import { describe, expect, it } from "vitest";
import { groupVersions } from "../player/src/features/item/labels.ts";
import { chooseVersion, playOrder, rankVersions } from "../player/src/features/player/choose-version.ts";
import { TICKS } from "../player/src/features/player/session.ts";
import { desktop, hdrDesktop, phone, track, version } from "./player-web-fixtures.ts";

const ids = (vs: { id: string }[]) => vs.map((v) => v.id);

describe("version choice", () => {
  it("prefers a version in a preferred language over a better picture", () => {
    const versions = [
      version("en-4k", { height: 2160, languages: ["en"] }),
      version("de-1080", { height: 1080, languages: ["de"] }),
    ];
    expect(chooseVersion(versions, { prefer: ["de", "en"], originalLanguage: "en", caps: hdrDesktop })?.id).toBe(
      "de-1080",
    );
    expect(chooseVersion(versions, { prefer: ["original", "en"], originalLanguage: "en", caps: desktop })?.id).toBe(
      "en-4k",
    );
  });

  it("then one the device plays as it is: HEVC HDR only where the screen and decoder can", () => {
    const versions = [
      version("hevc-hdr", { height: 2160, videoCodec: "hevc", hdr: "HDR10", languages: ["en"] }),
      version("avc", { height: 1080, videoCodec: "h264", languages: ["en"] }),
    ];
    const input = { prefer: ["en"], originalLanguage: "en" };
    expect(chooseVersion(versions, { ...input, caps: desktop })?.id).toBe("avc");
    expect(chooseVersion(versions, { ...input, caps: hdrDesktop })?.id).toBe("hevc-hdr");
  });

  it("then the tallest picture up to the screen's limit, before anything taller", () => {
    const versions = [
      version("2160", { height: 2160 }),
      version("720", { height: 720 }),
      version("1080", { height: 1080 }),
    ];
    const input = { prefer: ["en"], originalLanguage: null };
    expect(ids(rankVersions(versions, { ...input, caps: phone }))).toEqual(["1080", "720", "2160"]);
    expect(ids(rankVersions(versions, { ...input, caps: hdrDesktop }))[0]).toBe("2160");
  });

  it("puts a file on the server before a stream when everything else is equal", () => {
    const versions = [version("stream"), version("local", { origin: "local" })];
    expect(chooseVersion(versions, { prefer: ["en"], originalLanguage: null, caps: desktop })?.id).toBe("local");
  });

  it("ranks versions without a language between the matching ones and those in other languages", () => {
    const versions = [
      version("fr", { languages: ["fr"] }),
      version("none"),
      version("en", { audio: [track(1, "en", { isText: false })] }),
    ];
    expect(ids(rankVersions(versions, { prefer: ["en"], originalLanguage: null, caps: desktop }))).toEqual([
      "en",
      "none",
      "fr",
    ]);
  });

  it("never starts a file that may be another film by itself, however good it looks (2026-12-25)", () => {
    const versions = [
      version("sequel", { origin: "stream", height: 1080, languages: ["en"], unsure: true }),
      version("film", { height: 720 }),
    ];
    const input = { prefer: ["en"], originalLanguage: null, caps: desktop };
    expect(chooseVersion(versions, input)?.id).toBe("film");
    expect(ids(rankVersions(versions, input))).toEqual(["film", "sequel"]);
    // when the film's own version does not open, the other is not tried either
    expect(ids(playOrder(versions, undefined, input))).toEqual(["film"]);
    // picked by the user it plays
    expect(ids(playOrder(versions, "sequel", input))).toEqual(["sequel", "film"]);
    // nothing else there: nothing starts
    expect(chooseVersion(versions.slice(0, 1), input)).toBeUndefined();
    expect(playOrder(versions.slice(0, 1), undefined, input)).toEqual([]);
    expect(groupVersions(versions, ["en"], null).map((g) => [g.label, ids(g.versions)])).toEqual([
      ["version.groupUnknown", ["film"]],
      ["version.groupUnsure", ["sequel"]],
    ]);
  });

  it("puts a file of another length last once another one is known to fit, and never before", () => {
    const min = (n: number) => n * 60 * TICKS;
    const input = { prefer: ["en"], originalLanguage: null, caps: desktop, runtimeTicks: min(101) };
    const long = version("long", { height: 1080, runtimeTicks: min(122) });
    const unknown = version("unknown", { height: 720 });
    const fitting = version("fitting", { height: 480, runtimeTicks: min(104) });
    // Just played, its length is known now. The next start must not jump to a file nobody has looked into.
    expect(ids(rankVersions([unknown, long], input))).toEqual(["long", "unknown"]);
    expect(ids(rankVersions([long, unknown, fitting], input))).toEqual(["unknown", "fitting", "long"]);
    // the fitting one does not lose its place when its length becomes known
    const best = (runtimeTicks: number | null) => version("best", { height: 1080, runtimeTicks });
    for (const known of [null, min(101)]) expect(chooseVersion([best(known), unknown], input)?.id).toBe("best");
    // the title's own length is off: every file has the same one, and the picture decides
    const all = [version("a", { height: 720, runtimeTicks: min(122) }), long];
    expect(chooseVersion(all, input)?.id).toBe("long");
    // nothing that may be another film proves a length
    expect(chooseVersion([long, { ...fitting, unsure: true }], input)?.id).toBe("long");
    expect(chooseVersion([long, fitting], { ...input, runtimeTicks: null })?.id).toBe("long");
  });

  it("resumes the version played last, whatever this device would pick", () => {
    const versions = [version("best"), version("played", { height: 480 }), version("no-year", { unsure: true })];
    const input = { prefer: ["en"], originalLanguage: null, caps: desktop };
    const last = (id: string | null) => ({ ...input, last: { id, runtimeTicks: null } });
    expect(chooseVersion(versions, last("played"))?.id).toBe("played");
    expect(ids(playOrder(versions, undefined, last("played")))).toEqual(["played", "best"]);
    expect(chooseVersion(versions, last("no-year"))?.id).toBe("no-year");
    expect(ids(playOrder(versions, "best", last("played")))).toEqual(["best", "played"]);
    // not in the list any more
    expect(chooseVersion(versions, last("gone"))?.id).toBe("best");
    expect(chooseVersion(versions, last(null))?.id).toBe("best");
  });

  it("tries the one asked for (?v=) first, then the ranking", () => {
    const versions = [version("a", { origin: "local" }), version("b"), version("c", { height: 720 })];
    const input = { prefer: ["en"], originalLanguage: null, caps: desktop };
    expect(ids(playOrder(versions, "c", input))).toEqual(["c", "a", "b"]);
    expect(ids(playOrder(versions, "missing", input))).toEqual(["a", "b", "c"]);
    expect(chooseVersion([], input)).toBeUndefined();
  });
});
