// How fast the line between this device and the server is (docs/player.md §2.7e): the arithmetic, and the number the pages
// read. The timing itself is in measure.ts. Pure: tests run it under Node.
import { create } from "zustand";
import { SPEED_MAX_BYTES } from "../../../../src/player/contracts.ts";

/** An answer that took this long is long enough to tell, unless it is only a few round trips. */
const LONG_MS = 250;
const ROUND_TRIPS = 4;
const HALF_MB = 512 * 1024;

/** What has arrived `ms` after the headers. */
export interface Sample {
  ms: number;
  bytes: number;
}

/**
 * Bits per second from one timed answer; null when nothing came. The second half counts, for a connection starts slowly.
 * When it came in one go, the browser has kept it back and only the whole answer tells anything.
 */
export function speedOf(samples: readonly Sample[], headersMs: number): number | null {
  const last = samples.at(-1);
  if (!last || last.bytes <= 0) return null;
  const half = samples.find((s) => s.bytes >= last.bytes / 2);
  if (half && last.ms - half.ms >= 20) return ((last.bytes - half.bytes) * 8000) / (last.ms - half.ms);
  const ms = samples.length >= 3 && last.ms >= 20 ? last.ms : last.ms + headersMs;
  return (last.bytes * 8000) / Math.max(ms, 1);
}

/** Whether a timed answer was long enough, or a bigger one has to be asked for. */
export const longEnough = (ms: number, headersMs: number): boolean => ms >= Math.max(LONG_MS, ROUND_TRIPS * headersMs);

/**
 * How much to time next. A line that takes HALF_MB in half a second or less gets that and then the most there is; a slower
 * one what it takes half a second for, or "Play" would wait for seconds.
 */
export function nextSize(size: number, bps: number | null): number {
  const fits = Math.round(((bps ?? 0) * 2 * LONG_MS) / 8000);
  if (fits >= HALF_MB) return size < HALF_MB ? HALF_MB : SPEED_MAX_BYTES;
  return Math.min(SPEED_MAX_BYTES, Math.max(size * 2, fits));
}

/** The line as last measured, for the pages that choose a version. */
export const useLine = create<{ bps: number | null; at: number }>(() => ({ bps: null, at: 0 }));
