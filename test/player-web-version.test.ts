import { describe, expect, it } from "vitest";
import { chooseVersion, playOrder, rankVersions } from "../player/src/features/player/choose-version.ts";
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

  it("tries the one asked for (?v=) first, then the ranking", () => {
    const versions = [version("a", { origin: "local" }), version("b"), version("c", { height: 720 })];
    const input = { prefer: ["en"], originalLanguage: null, caps: desktop };
    expect(ids(playOrder(versions, "c", input))).toEqual(["c", "a", "b"]);
    expect(ids(playOrder(versions, "missing", input))).toEqual(["a", "b", "c"]);
    expect(chooseVersion([], input)).toBeUndefined();
  });
});
