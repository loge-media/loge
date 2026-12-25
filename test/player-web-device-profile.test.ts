import { describe, expect, it } from "vitest";
import {
  browserFamily,
  buildProfile,
  decodesVideo,
  heightFor,
  MAX_BITRATE,
  maxHeight,
  QUALITY_STEPS,
  readCaps,
} from "../src/player/device-profile.ts";
import { desktop, env, hdrDesktop, phone } from "./player-web-fixtures.ts";

describe("device caps", () => {
  it("tells browsers apart, webOS before Chromium", () => {
    expect(browserFamily("Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 Chrome/79.0 Safari/537.36")).toBe(
      "webos",
    );
    expect(browserFamily("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0")).toBe("firefox");
    expect(browserFamily("Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15")).toBe("webkit");
  });

  it("reads codecs, HLS and screen from the browser's answers", () => {
    expect(desktop).toMatchObject({
      browser: "chromium",
      mkv: true,
      nativeHls: false,
      phone: false,
      hdrDisplay: false,
    });
    expect(desktop.video.hevc.decode).toBe(false);
    expect(hdrDesktop.video.hevc).toEqual({ decode: true, main10: true });
    expect(hdrDesktop.videoRanges).toContain("HDR10");
    expect(phone).toMatchObject({ browser: "webkit", nativeHls: true, mse: false, phone: true, mkv: false });
    expect(maxHeight(phone)).toBe(1080);
    expect(maxHeight(hdrDesktop)).toBe(2160);
  });

  it("keeps the webOS branch: HDR and Dolby Vision without a media query, 5.1 audio", () => {
    const tv = readCaps(
      env(["avc1", "hvc1", "mp4a"], { userAgent: "Mozilla/5.0 (Web0S; Linux/SmartTV) Chrome/79.0 Safari/537.36" }),
    );
    expect(tv.hdrDisplay).toBe(true);
    expect(tv.videoRanges).toContain("DOVI");
    expect(tv.maxAudioChannels).toBe(6);
    const profile = buildProfile(tv);
    expect(profile.CodecProfiles.some((p) => p.Container === "mkv,webm")).toBe(true);
  });
});

describe("device profile", () => {
  it("lists what the browser decodes for direct play and HLS, capped at the bitrate asked for", () => {
    const p = buildProfile(desktop);
    expect(p.Name).toBe("Loge chromium");
    expect(p.MaxStreamingBitrate).toBe(MAX_BITRATE);
    expect(p.DirectPlayProfiles.map((d) => d.Container)).toEqual(["mp4,m4v", "mkv"]);
    expect(p.DirectPlayProfiles[0]?.VideoCodec).toBe("h264");
    expect(p.TranscodingProfiles[0]).toMatchObject({ Protocol: "hls", Container: "mp4", VideoCodec: "h264" });
    expect(buildProfile(desktop, 8_000_000).MaxStreamingBitrate).toBe(8_000_000);
    // what is encoded gets smaller, too; a taller file that is ready still plays as it is
    const small = buildProfile(desktop, 2_000_000, heightFor(2_000_000));
    expect(small.TranscodingProfiles[0]?.Conditions).toEqual([
      { Condition: "LessThanEqual", Property: "Width", Value: "1280", IsRequired: false },
    ]);
    expect(small.CodecProfiles).toEqual(buildProfile(desktop).CodecProfiles);
    expect(buildProfile(desktop, 2_000_000).TranscodingProfiles[0]).not.toHaveProperty("Conditions");
    expect(QUALITY_STEPS.map(heightFor)).toEqual([1080, 1080, 720, 720, 480]);
  });

  it("never plays a file as it is for its second audio track, which a browser would leave silent", () => {
    for (const caps of [desktop, phone])
      expect(buildProfile(caps).CodecProfiles).toContainEqual({
        Type: "VideoAudio",
        Conditions: [{ Condition: "Equals", Property: "IsSecondaryAudio", Value: "false", IsRequired: false }],
      });
  });

  it("sends 4K only to large screens, and image subtitles to be burned in", () => {
    const width = (caps: typeof desktop) =>
      buildProfile(caps).CodecProfiles.find((c) => c.Conditions.some((x) => x.Property === "Width"))?.Conditions[0]
        ?.Value;
    expect(width(hdrDesktop)).toBe("3840");
    expect(width(phone)).toBe("1920");
    expect(buildProfile(phone).SubtitleProfiles).toContainEqual({ Format: "pgssub", Method: "Encode" });
  });

  it("knows which versions play without a video transcode", () => {
    expect(decodesVideo(desktop, { videoCodec: "h264", hdr: null, height: 1080 })).toBe(true);
    expect(decodesVideo(desktop, { videoCodec: "hevc", hdr: null, height: 1080 })).toBe(false);
    expect(decodesVideo(hdrDesktop, { videoCodec: "HEVC", hdr: "HDR10", height: 2160 })).toBe(true);
    expect(decodesVideo(hdrDesktop, { videoCodec: "hevc", hdr: "DV", height: 2160 })).toBe(false);
    expect(decodesVideo(desktop, { videoCodec: null, hdr: null, height: null })).toBe(false);
  });
});
