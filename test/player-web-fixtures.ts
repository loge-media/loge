// Invented versions and tracks for the player SPA's tests. No real titles, people or hosts.
import type { Track, Version } from "../src/player/contracts.ts";
import { type Caps, type ProbeEnv, readCaps } from "../src/player/device-profile.ts";

export function track(index: number, language: string | null, extra: Partial<Track> = {}): Track {
  return {
    index,
    title: null,
    language,
    codec: "aac",
    channels: 2,
    isDefault: false,
    isForced: false,
    isText: true,
    ...extra,
  };
}

export function version(id: string, extra: Partial<Version> = {}): Version {
  return {
    id,
    origin: "stream",
    name: null,
    height: 1080,
    hdr: null,
    videoCodec: "h264",
    sizeGb: null,
    audio: [],
    subtitles: [],
    languages: [],
    unsure: false,
    runtimeTicks: null,
    bitrate: null,
    ...extra,
  };
}

/** A browser that answers `canPlayType` from a list of what it plays. */
export function env(plays: string[], extra: Partial<ProbeEnv> = {}): ProbeEnv {
  return {
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36",
    canPlayType: (type) => (plays.some((p) => type.includes(p)) ? "probably" : ""),
    mse: true,
    hdrDisplay: false,
    screen: { width: 1920, height: 1080, dpr: 1 },
    coarsePointer: false,
    ...extra,
  };
}

/** A desktop Chromium with H.264, AAC and Matroska, an SDR 1080p screen. */
export const desktop: Caps = readCaps(env(["avc1", "mp4a", "x-matroska", "audio/mpeg"]));
/** The same with HEVC 10-bit and an HDR 4K screen. */
export const hdrDesktop: Caps = readCaps(
  env(["avc1", "mp4a", "x-matroska", "hvc1", "hev1"], {
    hdrDisplay: true,
    screen: { width: 3840, height: 2160, dpr: 1 },
  }),
);
/** A phone: coarse pointer, narrow screen, Safari with native HLS. */
export const phone: Caps = readCaps(
  env(["avc1", "mp4a", "mpegurl"], {
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    coarsePointer: true,
    screen: { width: 390, height: 844, dpr: 3 },
    mse: false,
  }),
);
