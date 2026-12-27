// "Why is it hanging?" Pure: tests run it under Node, and the stall hint turns the answer into words.
//
// A stall has four usual causes, and the player can tell them apart:
//  - nobody is there: the server restarts, sleeps or has lost its network,
//  - this device's connection: what it receives from the server is less than the stream needs. The line is timed while the
//    film waits (line.ts), because neither the buffer nor hls.js can say who is slow: with a slow encoder or a slow source
//    little arrives as well,
//  - the server: Jellyfin's encoder runs below real time,
//  - the source: a stream from the internet that arrives slowly at the server. Jellyfin then copies the video and still
//    can't keep up, or the file is only passed on, the line has room to spare and the buffer does not fill.
import type { PlayHealth } from "../../../../src/player/contracts.ts";

export type StallCause = "offline" | "away" | "device" | "server" | "source" | "unknown";

/** Which explanation fits; the SPA's catalogue has one sentence for each. */
export type StallReason =
  | "offline"
  /** nobody answers at the server's address, or Jellyfin does not */
  | "server-away"
  /** the server only copies the video and still runs below real time */
  | "source-slow-to-server"
  /** nothing to measure on the server, the device could receive enough: the remote source is slow */
  | "source-slow"
  | "server-slow"
  /** the server converts, and the first piece from here on is not done yet */
  | "server-first"
  /** the line carries less than the stream needs */
  | "device-bandwidth"
  /** the buffer fills slower than real time while the server keeps up */
  | "device-fill"
  /** as "device-fill", but the source of the stream may be the slow one */
  | "device-or-source"
  | "unknown";

export interface StallFacts {
  online: boolean;
  /** The server was asked and is not there (away.ts). */
  away?: boolean;
  /** What the stream needs, bits/s. */
  bitrate: number | null;
  /** What the line between this device and the server carries, bits/s, if it could be told. */
  bandwidth: number | null;
  /** Media seconds buffered per wall second while waiting; < 1 means delivery is slower than real time. */
  fillRate: number | null;
  /** The source is a stream from the internet, not a file on the server. */
  remote: boolean;
  /** Nothing of the film is here yet, because it has just begun or was moved, and the encoder gets on. */
  first?: boolean;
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
  /** Another version (another source, a smaller one, or one that needs no encoding) would help. */
  other: boolean;
}

/** Below this share of real time something is too slow. */
const TOO_SLOW = 0.95;
/** The line has to carry this much more than the average of a film. */
const ROOM = 1.1;

/** What the whole line carries: what the timing got, and what the waiting film took of it at the same time. */
export function wholeLine(timed: number | null, fillRate: number | null, bitrate: number | null): number | null {
  if (timed === null) return null;
  return Math.round(timed + Math.max(0, fillRate ?? 0) * (bitrate ?? 0));
}

export function diagnose(f: StallFacts): Diagnosis {
  const t = f.server;
  const result = (
    cause: StallCause,
    reason: StallReason,
    helps: { lower?: boolean; other?: boolean },
    extra: Partial<Pick<Diagnosis, "speed" | "hardware" | "bandwidth">> = {},
  ): Diagnosis => ({
    ...{ cause, reason, speed: null, hardware: null, bandwidth: null, bitrate: f.bitrate, ...extra },
    lower: helps.lower === true,
    other: helps.other === true,
  });

  if (!f.online) return result("offline", "offline", {});
  if (f.away) return result("away", "server-away", {});

  const { bandwidth, bitrate, fillRate } = f;
  const thin = bandwidth !== null && bitrate !== null && bandwidth < bitrate * ROOM;

  // It makes pictures, but no piece of the film is whole yet. When it is quick and the line is not, the piece is on its way.
  if (f.first && t && t.speed !== null && !t.videoDirect && !(thin && t.speed >= TOO_SLOW)) {
    const slow = t.speed < TOO_SLOW;
    return result("server", "server-first", { lower: slow, other: slow }, { speed: t.speed, hardware: t.hardware });
  }

  // Jellyfin does not wait for the device, so a slow encoder is never the line's fault.
  if (t && t.speed !== null && t.speed < TOO_SLOW) {
    // Hardware is quick: when it still waits, then for the file.
    if (t.videoDirect || (f.remote && t.hardware)) {
      return result("source", "source-slow-to-server", { other: true }, { speed: t.speed });
    }
    return result("server", "server-slow", { lower: true, other: true }, { speed: t.speed, hardware: t.hardware });
  }

  if (thin) {
    return result("device", "device-bandwidth", { lower: true, other: true }, { bandwidth });
  }
  const roomy = bandwidth !== null && bitrate !== null;
  const slow = fillRate !== null && fillRate < 0.9;

  if (t === null && f.remote) {
    // Passed on as it is. A lower quality reads the same file from the same source, so it only helps a slow line.
    if (roomy) return result("source", "source-slow", { other: true });
    if (slow) return result("unknown", "device-or-source", { lower: true, other: true });
    return result("unknown", "unknown", { other: true });
  }
  // The server keeps up (or isn't encoding) but the buffer still fills slower than real time.
  const serverFine = t === null || (t !== undefined && t.speed !== null && t.speed >= 1.1);
  if (slow && serverFine && !roomy) return result("device", "device-fill", { lower: true, other: true });

  return result("unknown", "unknown", { other: true });
}
