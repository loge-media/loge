// What a browser can decode, and the Jellyfin `DeviceProfile` the player sends with PlaybackInfo (docs/player.md
// §2.9). Pure: no DOM access. The SPA probes the browser (`player/src/features/player/probe.ts`) and hands the result
// in as a `ProbeEnv`; tests hand in invented ones. Our own code: jellyfin-web is read for behaviour, never copied.
// The webOS branch does nothing in a desktop or phone browser; it stays as data for the TV app (B2.4).

export type BrowserFamily = "chromium" | "firefox" | "webkit" | "webos" | "other";

export type VideoCodec = "h264" | "hevc" | "av1" | "vp9";
export type AudioCodec = "aac" | "mp3" | "opus" | "flac" | "ac3" | "eac3";
export type VideoRange =
  | "SDR"
  | "HDR10"
  | "HDR10Plus"
  | "HLG"
  | "DOVI"
  | "DOVIWithHDR10"
  | "DOVIWithHLG"
  | "DOVIWithSDR";

/** What this browser and screen can do. */
export interface Caps {
  browser: BrowserFamily;
  /** `MediaSource` or `ManagedMediaSource` (iOS 17+) is there, so hls.js can run. */
  mse: boolean;
  /** The video element plays HLS itself (Safari, iOS). */
  nativeHls: boolean;
  /** Matroska direct play: `canPlayType` says so and the browser is not Firefox or WebKit (they claim it wrongly). */
  mkv: boolean;
  video: Record<VideoCodec, { decode: boolean; main10: boolean }>;
  audio: Record<AudioCodec, boolean>;
  /** The screen shows HDR (`dynamic-range: high`). */
  hdrDisplay: boolean;
  /** Ranges the decoder and screen handle; Dolby Vision only on Safari and webOS. */
  videoRanges: VideoRange[];
  maxAudioChannels: number;
  /** Long edge in device pixels, short edge in CSS pixels. */
  screen: { longEdgePx: number; shortEdgeCss: number };
  /** A coarse pointer and a short edge below 600 CSS px. */
  phone: boolean;
}

/** The minimal surface of a browser the caps are read from. */
export interface ProbeEnv {
  userAgent: string;
  canPlayType: (type: string) => string;
  mse: boolean;
  hdrDisplay: boolean;
  screen: { width: number; height: number; dpr: number };
  coarsePointer: boolean;
}

/**
 * The bitrate the player asks for without a limit, in bits/s. High enough that a 4K remux from the library plays
 * directly on a home network. Jellyfin only transcodes when a version needs more than the cap.
 */
export const MAX_BITRATE = 120_000_000;

/** The qualities to pick from, highest first; "lower quality" walks down the same steps. */
export const QUALITY_STEPS = [20_000_000, 8_000_000, 4_000_000, 2_000_000, 1_000_000] as const;

/**
 * The tallest picture worth encoding at this bitrate. Jellyfin has a table of its own, which leaves 1080p at bitrates
 * where it is blocky and costs a server without hardware more than it can do.
 */
export function heightFor(bitrate: number): number {
  if (bitrate >= 25_000_000) return 2160;
  if (bitrate >= 7_000_000) return 1080;
  if (bitrate >= 1_800_000) return 720;
  if (bitrate >= 800_000) return 480;
  return 360;
}
const WIDTHS: Record<number, number> = { 1080: 1920, 720: 1280, 480: 854, 360: 640 };

/** Direct download of a whole file (a `stream.<ext>` without transcoding) may use this much. */
const MAX_STATIC_BITRATE = 100_000_000;

export function browserFamily(ua: string): BrowserFamily {
  if (/Web0S|webOS/.test(ua)) return "webos";
  if (/Firefox\//.test(ua)) return "firefox";
  if (/Chrome\/|CriOS\/|Edg\//.test(ua)) return "chromium";
  if (/Safari\//.test(ua)) return "webkit";
  return "other";
}

const yes = (s: string) => s === "probably" || s === "maybe";

/** Caps from what the browser answered. */
export function readCaps(env: ProbeEnv): Caps {
  const browser = browserFamily(env.userAgent);
  const mp4 = (codecs: string) => yes(env.canPlayType(`video/mp4; codecs="${codecs}"`));
  const audio = (type: string) => yes(env.canPlayType(type));
  const hevc = mp4("hvc1.1.6.L120.90") || mp4("hev1.1.6.L120.90");
  const hevc10 = mp4("hvc1.2.4.L153.B0") || mp4("hev1.2.4.L153.B0");
  const av1 = mp4("av01.0.08M.08");
  const av110 = mp4("av01.0.08M.10");
  // webOS 6 has no `dynamic-range` media query, but its 4K panels show HDR10.
  const webos = browser === "webos";
  const hdr = env.hdrDisplay || webos;
  const ranges: VideoRange[] = ["SDR"];
  if (hdr) ranges.push("HDR10", "HLG");
  if (hdr && browser === "webkit") ranges.push("DOVI", "DOVIWithHDR10");
  if (webos) ranges.push("DOVI", "DOVIWithHDR10", "DOVIWithHLG", "DOVIWithSDR");
  const longEdge = Math.max(env.screen.width, env.screen.height) * env.screen.dpr;
  const shortCss = Math.min(env.screen.width, env.screen.height);
  return {
    browser,
    mse: env.mse,
    nativeHls: yes(env.canPlayType("application/vnd.apple.mpegurl")),
    mkv: webos || (browser !== "firefox" && browser !== "webkit" && yes(env.canPlayType("video/x-matroska"))),
    video: {
      h264: { decode: mp4("avc1.640029") || mp4("avc1.42E01E"), main10: false },
      hevc: { decode: hevc, main10: hevc10 },
      av1: { decode: av1, main10: av110 },
      vp9: { decode: yes(env.canPlayType('video/webm; codecs="vp9"')), main10: false },
    },
    audio: {
      aac: audio('audio/mp4; codecs="mp4a.40.2"'),
      mp3: audio("audio/mpeg"),
      opus: audio('audio/webm; codecs="opus"') || audio('audio/mp4; codecs="opus"'),
      flac: audio('audio/mp4; codecs="flac"') || audio("audio/flac"),
      ac3: audio('audio/mp4; codecs="ac-3"'),
      eac3: audio('audio/mp4; codecs="ec-3"'),
    },
    hdrDisplay: hdr,
    videoRanges: ranges,
    // A TV passes AC3/EAC3 5.1 on to its sound system; browsers mix down to stereo.
    maxAudioChannels: webos ? 6 : 2,
    screen: { longEdgePx: longEdge, shortEdgeCss: shortCss },
    phone: env.coarsePointer && shortCss < 600,
  };
}

/** The tallest picture worth sending to this screen: 2160 on large screens, otherwise 1080. */
export function maxHeight(caps: Caps): number {
  return !caps.phone && caps.screen.longEdgePx >= 2560 ? 2160 : 1080;
}

export interface DirectPlayProfile {
  Container: string;
  Type: "Video" | "Audio";
  VideoCodec?: string;
  AudioCodec?: string;
}

export interface TranscodingProfile {
  Container: string;
  Type: "Video" | "Audio";
  Protocol: "hls" | "http";
  VideoCodec: string;
  AudioCodec: string;
  Context: "Streaming" | "Static";
  BreakOnNonKeyFrames?: boolean;
  MaxAudioChannels?: string;
  /** Only for what Jellyfin encodes; the same in a codec profile would also keep a taller file from playing directly. */
  Conditions?: ProfileCondition[];
}

export interface ProfileCondition {
  Condition: "Equals" | "NotEquals" | "LessThanEqual" | "GreaterThanEqual" | "EqualsAny";
  Property: string;
  Value: string;
  IsRequired: boolean;
}

export interface CodecProfile {
  Type: "Video" | "VideoAudio" | "Audio";
  Codec?: string;
  /** Limits the profile to these containers (Jellyfin applies every matching profile). */
  Container?: string;
  Conditions: ProfileCondition[];
}

export interface SubtitleProfile {
  Format: string;
  Method: "External" | "Encode" | "Embed" | "Hls";
}

/** The part of Jellyfin's `DeviceProfile` the player sends with PlaybackInfo. */
export interface DeviceProfile {
  Name: string;
  MaxStreamingBitrate: number;
  MaxStaticBitrate: number;
  DirectPlayProfiles: DirectPlayProfile[];
  TranscodingProfiles: TranscodingProfile[];
  CodecProfiles: CodecProfile[];
  SubtitleProfiles: SubtitleProfile[];
}

/**
 * The `DeviceProfile` for these caps, capped at `maxBitrate` (bits/s). `encodeHeight`: what has to be encoded is no
 * taller. Not for a version that fits the cap: Jellyfin then re-encodes a picture it could have copied.
 */
export function buildProfile(caps: Caps, maxBitrate: number = MAX_BITRATE, encodeHeight?: number): DeviceProfile {
  const v = caps.video;
  const videoCodecs = ["h264"];
  if (v.hevc.decode) videoCodecs.push("hevc");
  if (v.av1.decode) videoCodecs.push("av1");
  if (v.vp9.decode) videoCodecs.push("vp9");
  const audioCodecs = ["aac"];
  for (const c of ["mp3", "opus", "flac", "ac3", "eac3"] as const) if (caps.audio[c]) audioCodecs.push(c);

  const direct: DirectPlayProfile[] = [
    { Container: "mp4,m4v", Type: "Video", VideoCodec: videoCodecs.join(","), AudioCodec: audioCodecs.join(",") },
  ];
  if (v.vp9.decode || v.av1.decode) {
    const webm = ["vp8"];
    if (v.vp9.decode) webm.push("vp9");
    if (v.av1.decode) webm.push("av1");
    direct.push({ Container: "webm", Type: "Video", VideoCodec: webm.join(","), AudioCodec: "vorbis,opus" });
  }
  if (caps.mkv) {
    direct.push({
      Container: "mkv",
      Type: "Video",
      VideoCodec: videoCodecs.join(","),
      AudioCodec: audioCodecs.join(","),
    });
  }

  // HLS in fMP4: Jellyfin copies whatever this browser decodes and only encodes the rest.
  const hlsVideo = videoCodecs.filter((c) => c !== "vp9" || caps.browser !== "webkit");
  const hlsAudio = ["aac"];
  if (caps.audio.ac3) hlsAudio.push("ac3");
  if (caps.audio.eac3) hlsAudio.push("eac3");
  if (caps.audio.opus && caps.browser !== "webkit") hlsAudio.push("opus");
  if (caps.audio.flac) hlsAudio.push("flac");

  const rangeCondition: ProfileCondition = {
    Condition: "EqualsAny",
    Property: "VideoRangeType",
    Value: caps.videoRanges.join("|"),
    IsRequired: false,
  };
  const maxWidth = maxHeight(caps) >= 2160 ? 3840 : 1920;
  const encodeWidth = encodeHeight && WIDTHS[encodeHeight];

  const codecProfiles: CodecProfile[] = [
    {
      Type: "Video",
      Codec: "h264",
      Conditions: [
        {
          Condition: "EqualsAny",
          Property: "VideoProfile",
          Value: "high|main|baseline|constrained baseline",
          IsRequired: false,
        },
        { Condition: "LessThanEqual", Property: "VideoBitDepth", Value: "8", IsRequired: false },
        { Condition: "LessThanEqual", Property: "VideoLevel", Value: "52", IsRequired: false },
        { Condition: "EqualsAny", Property: "VideoRangeType", Value: "SDR", IsRequired: false },
      ],
    },
    { Type: "Video", Codec: "hevc", Conditions: [rangeCondition] },
    { Type: "Video", Codec: "av1", Conditions: [rangeCondition] },
    // A browser plays a file's first audio track and offers no choice: for another one Jellyfin has to send a stream with
    // that track in it (the video is copied), or the menu would say German and the film speak English.
    {
      Type: "VideoAudio",
      Conditions: [{ Condition: "Equals", Property: "IsSecondaryAudio", Value: "false", IsRequired: false }],
    },
  ];
  // webOS before 25 shows Dolby Vision from MKV only as HDR10. Without DV ranges for MKV, Jellyfin copies the video
  // into HLS fMP4 instead (no re-encode), where the TV signals Dolby Vision.
  if (caps.browser === "webos") {
    codecProfiles.push({
      Type: "Video",
      Codec: "hevc",
      Container: "mkv,webm",
      Conditions: [
        {
          Condition: "EqualsAny",
          Property: "VideoRangeType",
          Value: caps.videoRanges.filter((r) => !r.startsWith("DOVI")).join("|"),
          IsRequired: false,
        },
      ],
    });
  }
  codecProfiles.push({
    Type: "Video",
    Conditions: [{ Condition: "LessThanEqual", Property: "Width", Value: String(maxWidth), IsRequired: false }],
  });

  return {
    Name: `Loge ${caps.browser}`,
    MaxStreamingBitrate: maxBitrate,
    MaxStaticBitrate: Math.min(maxBitrate, MAX_STATIC_BITRATE),
    DirectPlayProfiles: direct,
    TranscodingProfiles: [
      {
        Container: "mp4",
        Type: "Video",
        Protocol: "hls",
        VideoCodec: hlsVideo.join(","),
        AudioCodec: hlsAudio.join(","),
        Context: "Streaming",
        BreakOnNonKeyFrames: true,
        MaxAudioChannels: String(caps.maxAudioChannels),
        ...(encodeWidth
          ? {
              Conditions: [
                { Condition: "LessThanEqual", Property: "Width", Value: String(encodeWidth), IsRequired: false },
              ],
            }
          : {}),
      },
    ],
    CodecProfiles: codecProfiles,
    SubtitleProfiles: [
      { Format: "vtt", Method: "External" },
      { Format: "subrip", Method: "External" },
      { Format: "srt", Method: "External" },
      { Format: "ass", Method: "External" },
      { Format: "ssa", Method: "External" },
      { Format: "pgssub", Method: "Encode" },
      { Format: "dvdsub", Method: "Encode" },
      { Format: "dvbsub", Method: "Encode" },
    ],
  };
}

/** Whether this device decodes a version's video as it is (codec and HDR), so it needs no video transcode. */
export function decodesVideo(
  caps: Caps,
  version: { videoCodec: string | null; hdr: string | null; height: number | null },
): boolean {
  const codec = normaliseCodec(version.videoCodec);
  if (!codec) return false;
  const c = caps.video[codec];
  if (!c.decode) return false;
  if (!version.hdr) return true;
  if (codec === "h264") return false;
  const hdr = version.hdr.toUpperCase();
  if (hdr === "DV") return caps.videoRanges.includes("DOVI");
  return caps.videoRanges.includes("HDR10") && c.main10;
}

/** "h264", "avc", "x265", "HEVC" … → the codec the caps know, or null. */
export function normaliseCodec(codec: string | null): VideoCodec | null {
  if (!codec) return null;
  const c = codec.toLowerCase();
  if (/^(h\.?264|avc1?|x264)$/.test(c)) return "h264";
  if (/^(h\.?265|hevc|hvc1|hev1|x265)$/.test(c)) return "hevc";
  if (/^(av1|av01)$/.test(c)) return "av1";
  if (c === "vp9") return "vp9";
  return null;
}
