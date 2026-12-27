// What the player reads from a stream's name. The rows are common release and add-on styles; what Loge's AIOStreams
// formatter writes is still to be checked on a real install (docs/player.md §0.2, question 1).
import { describe, expect, it } from "vitest";
import { toIso1 } from "../src/player/languages.ts";
import { codecInName, onlyFile, parseStreamName, sameFile } from "../src/player/stream-names.ts";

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
    expect(parseStreamName(raw)).toEqual({
      ...{ bitrate: null, name, height, hdr, sizeGb, languages: [...languages], ready: null },
    });
  });

  it("reads the data rate, and the small pictures of Loge's own format", () => {
    const small = "💿 HD\n🎬 Harbor (2003) \n🎥 WEB-DL 🎞️ AVC \n📦 1.4 GB 📊 2.1 Mbps ";
    expect(parseStreamName(small)).toMatchObject({ height: 720, bitrate: 2_100_000, sizeGb: 1.4 });
    expect(parseStreamName("💩 Low Quality\n📊 850 Kbps")).toMatchObject({ height: 480, bitrate: 850_000 });
    // a release's own words
    expect(parseStreamName("🚀 FHD\n🎥 HC HD-Rip").height).toBe(1080);
    expect(parseStreamName("HC HD-Rip 12 Mbps")).toMatchObject({ height: null, bitrate: null });
  });

  it("reads the video codec for as long as nobody has looked into the file", () => {
    expect(codecInName("🎞️ AVC")).toBe("h264");
    expect(codecInName("Harbor.2003.1080p.x265-grp")).toBe("hevc");
    expect(codecInName("Harbor.2003.H.264")).toBe("h264");
    expect(codecInName("🎞️ AV1")).toBe("av1");
    expect(codecInName("Harbor (2003)")).toBeNull();
    expect(codecInName(null)).toBeNull();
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

  it("knows whether the debrid service has the file, when the name says so", () => {
    const line = (mark: string) => `🚀 FHD\n🎬 Quiet Harbor (2003)\n📦 5 GB\n${mark} (RG) 🔍Some add-on`;
    expect(parseStreamName(line("⚡Ready")).ready).toBe(true);
    expect(parseStreamName(line("❌ Not Ready")).ready).toBe(false);
    expect(parseStreamName("Ready or Not Ready 1080p").ready).toBeNull();
  });

  it("knows a file again once it is ready, by all that does not change with that", () => {
    const line = (size: string, group: string, last: string, height = "🚀 FHD") =>
      `${height}\n🎬 Quiet Harbor (2003)\n📦 ${size} ${last.includes("Not") ? "🌱 12 " : ""}\n🏷️ ${group} 📡 Some indexer\n${last} (RG) 🔍Some add-on`;
    const before = line("5 GB", "GROUP", "❌ Not Ready");
    const same = { Name: line("5 GB", "GROUP", "⚡Ready") };
    const others = [
      { Name: line("5 GB", "OTHER", "⚡Ready") },
      { Name: line("9 GB", "GROUP", "⚡Ready") },
      { Name: line("5 GB", "GROUP", "⚡Ready", "💿 HD") },
    ];
    expect(sameFile(before, [...others, same])).toBe(same);
    // the file in the torrent is a little smaller than the torrent
    const smaller = { Name: line("4.8 GB", "GROUP", "⚡Ready") };
    expect(sameFile(before, [...others, smaller])).toBe(smaller);
    expect(sameFile(before, [smaller, { Name: line("4.9 GB", "GROUP", "⚡Ready") }])).toBeUndefined();
    expect(sameFile(before, others)).toBeUndefined();
    expect(onlyFile(before, [...others, same])).toBe(same);
    expect(onlyFile(before, [same, { Name: line("5 GB", "GROUP", "❌ Not Ready") }])).toBeUndefined();
    for (const nothing of [null, undefined, ""]) expect(sameFile(nothing, [{ Name: null }, same])).toBeUndefined();
  });
});
