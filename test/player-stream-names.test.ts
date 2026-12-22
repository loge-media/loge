// What the player reads from a stream's name. The rows are common release and add-on styles; what Loge's AIOStreams
// formatter writes is still to be checked on a real install (docs/player.md §0.2, question 1).
import { describe, expect, it } from "vitest";
import { toIso1 } from "../src/player/languages.ts";
import { parseStreamName } from "../src/player/stream-names.ts";

describe("stream names", () => {
  it.each([
    ["⚡ 2160p WEB-DL DV HDR10 🇬🇧 🇩🇪 18.4 GB", "2160p WEB-DL DV HDR10 🇬🇧 🇩🇪 18.4 GB", 2160, "DV", 18.4, ["en", "de"]],
    ["⚡1080p WEB-DL AVC EN·DE 4.2 GB", "1080p WEB-DL AVC EN·DE 4.2 GB", 1080, null, 4.2, ["en", "de"]],
    ["[RD+] 4K UHD HDR10+ | Multi | 52,3 GB", "[RD+] 4K UHD HDR10+ | Multi | 52,3 GB", 2160, "HDR10+", 52.3, ["multi"]],
    ["720p HDTV x264 English 850 MB", "720p HDTV x264 English 850 MB", 720, null, 0.9, ["en"]],
    [
      "Film.2001.1080p.BluRay.x265.HDR.GER.ENG-GROUP",
      "Film.2001.1080p.BluRay.x265.HDR.GER.ENG-GROUP",
      1080,
      "HDR",
      null,
      ["de", "en"],
    ],
    ["🎬 480p DVDRip French/Italian 1.4GiB", "480p DVDRip French/Italian 1.4GiB", 480, null, 1.5, ["fr", "it"]],
    [
      "Dolby Vision 2160p REMUX Dual Audio 60 GB",
      "Dolby Vision 2160p REMUX Dual Audio 60 GB",
      2160,
      "DV",
      60,
      ["multi"],
    ],
    ["HDR10 1080p Latino 🇯🇵 3 GB", "HDR10 1080p Latino 🇯🇵 3 GB", 1080, "HDR10", 3, ["es", "ja"]],
    ["🌐 1080p HLG 2.0 TB", "1080p HLG 2.0 TB", 1080, "HDR", 2000, ["multi"]],
    ["DVDRip TS UK", "DVDRip TS UK", null, null, null, []],
    ["  \n  ", null, null, null, null, []],
    ["DVD 576i", "DVD 576i", 576, null, null, []],
  ] as const)("%s", (raw, name, height, hdr, sizeGb, languages) => {
    expect(parseStreamName(raw)).toEqual({ name, height, hdr, sizeGb, languages: [...languages] });
  });

  it("does not take parts of words for codes", () => {
    expect(parseStreamName("DEVIL ITALIC ENGINE 1080px").languages).toEqual([]);
    expect(parseStreamName("1080px").height).toBeNull();
    expect(parseStreamName("ADV HDRip").hdr).toBeNull();
  });

  it("track languages to two letters", () => {
    expect(toIso1("eng")).toBe("en");
    expect(toIso1("ger")).toBe("de");
    expect(toIso1("deu")).toBe("de");
    expect(toIso1("fre")).toBe("fr");
    expect(toIso1("pt-BR")).toBe("pt");
    expect(toIso1("und")).toBeNull();
    expect(toIso1("")).toBeNull();
    expect(toIso1("xyz")).toBeNull();
  });
});
