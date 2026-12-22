// "Why is it hanging?" Pure: tests run it under Node, and the stall hint turns the answer into words.
//
// A stall has three usual causes, and the player can tell them apart:
//  - this device's connection: it receives less than the stream needs (hls.js measures it; otherwise the buffer
//    fills slower than real time while the server keeps up),
//  - the server: Jellyfin's encoder runs below real time,
//  - the source: a stream from the internet that arrives slowly. Jellyfin then copies the video and still can't keep
//    up, or the source is remote and both the device and the server look fine.
import type { PlayHealth } from "../../../../src/player/contracts.ts";

export type StallCause = "offline" | "device" | "server" | "source" | "unknown";

/** Which explanation fits; the SPA's catalogue has one sentence for each. */
export type StallReason =
  | "offline"
  /** the encoder copies the video (or the source is remote) and still runs below real time */
  | "source-slow-to-server"
  /** nothing to measure on the server, the device receives enough: the remote source is slow */
  | "source-slow"
  | "server-slow"
  /** hls.js measured less bandwidth than the stream needs */
  | "device-bandwidth"
  /** the buffer fills slower than real time while the server keeps up */
  | "device-fill"
  | "unknown";

export interface StallFacts {
  online: boolean;
  /** What the stream needs, bits/s. */
  bitrate: number | null;
  /** What this device receives, bits/s (hls.js estimate), if known. */
  bandwidth: number | null;
  /** Media seconds buffered per wall second while waiting; < 1 means delivery is slower than real time. */
  fillRate: number | null;
  /** The source is a stream from the internet, not a file on the server. */
  remote: boolean;
  /** Jellyfin's encoder for this playback; null = not encoding, undefined = unknown (not asked or failed). */
  server: PlayHealth["transcode"] | undefined;
}

export interface Diagnosis {
  cause: StallCause;
  reason: StallReason;
  /** Numbers the sentence may use. */
  speed: number | null;
  hardware: boolean | null;
  bandwidth: number | null;
  bitrate: number | null;
  /** A lower quality would help: the device or the server is too slow for this one. */
  lower: boolean;
  /** Another version (another source, or one that needs no encoding) would help. */
  other: boolean;
}

function result(
  cause: StallCause,
  reason: StallReason,
  f: StallFacts,
  lower: boolean,
  other: boolean,
  extra: Partial<Pick<Diagnosis, "speed" | "hardware" | "bandwidth">> = {},
): Diagnosis {
  return {
    cause,
    reason,
    speed: extra.speed ?? null,
    hardware: extra.hardware ?? null,
    bandwidth: extra.bandwidth ?? null,
    bitrate: f.bitrate,
    lower,
    other,
  };
}

export function diagnose(f: StallFacts): Diagnosis {
  if (!f.online) return result("offline", "offline", f, false, false);

  const t = f.server;
  if (t && t.speed !== null && t.speed < 0.95) {
    if (t.videoDirect || f.remote) return result("source", "source-slow-to-server", f, false, true, { speed: t.speed });
    return result("server", "server-slow", f, true, true, { speed: t.speed, hardware: t.hardware });
  }

  if (f.bandwidth !== null && f.bitrate !== null && f.bandwidth < f.bitrate * 1.1) {
    return result("device", "device-bandwidth", f, true, false, { bandwidth: f.bandwidth });
  }

  // The server keeps up (or isn't encoding) but the buffer still fills slower than real time.
  const serverFine = t === null || (t !== undefined && t.speed !== null && t.speed >= 1.1);
  if (f.fillRate !== null && f.fillRate < 0.9 && serverFine && !(f.remote && t === null)) {
    return result("device", "device-fill", f, true, false);
  }

  // A remote source played straight through (nothing to measure on the server) with a device that receives enough.
  if (f.remote && (t === null || t === undefined)) return result("source", "source-slow", f, false, true);

  return result("unknown", "unknown", f, false, true);
}

/** The cap for "lower quality": the first step clearly below what the stream needs now, or null at the bottom. */
export function lowerBitrate(steps: readonly number[], current: number, needs: number | null): number | null {
  const now = Math.min(needs ?? current, current);
  return steps.find((b) => b < now * 0.8) ?? null;
}
