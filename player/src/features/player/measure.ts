// Times the line between this device and the server (docs/player.md §2.7e). A few bytes are timed before the first "Play",
// mostly while the title's page is still being read. Kept in memory for a while, and forgotten when the device changes
// networks.
import { SPEED_MAX_BYTES } from "../../../../src/player/contracts.ts";
import { longEnough, type Sample, speedOf, useLine } from "./line.ts";

/** One answer at a time, each bigger than the last: a slow line is known after the first and never gets the others. */
const SIZES = [64 * 1024, 512 * 1024, SPEED_MAX_BYTES] as const;
/** "Play" does not wait longer than this for a number. */
const PATIENCE_MS = 2_500;
const KEEP_MS = 10 * 60_000;
/** A device that was away for this long may be somewhere else now; iPhones do not tell of a change of network. */
const AWAY_MS = 30_000;

async function timed(bytes: number, signal: AbortSignal): Promise<{ bps: number | null; enough: boolean }> {
  const start = performance.now();
  const res = await fetch(`/api/speed?bytes=${bytes}`, { cache: "no-store", credentials: "same-origin", signal });
  if (!res.ok || !res.body) throw new Error("speed");
  const headers = performance.now();
  const samples: Sample[] = [];
  let got = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.byteLength;
      samples.push({ ms: performance.now() - headers, bytes: got });
    }
  } catch (err) {
    // Out of time in the middle: what came is a number, too.
    if (!signal.aborted || got === 0) throw err;
    samples.push({ ms: performance.now() - headers, bytes: got });
    return { bps: speedOf(samples, headers - start), enough: true };
  }
  return {
    bps: speedOf(samples, headers - start),
    enough: longEnough(samples.at(-1)?.ms ?? 0, headers - start),
  };
}

/** Times the line; null when it could not be told in time. */
export async function measure(): Promise<number | null> {
  const signal = AbortSignal.timeout(PATIENCE_MS);
  let bps: number | null = null;
  try {
    for (const size of SIZES) {
      const r = await timed(size, signal);
      bps = r.bps ?? bps;
      if (r.enough) break;
    }
  } catch {
    // whatever is known so far
  }
  return bps;
}

let running: Promise<number | null> | null = null;

/** The line's speed: as known, or measured now. */
export function lineSpeed(): Promise<number | null> {
  watchNetwork();
  const { bps, at } = useLine.getState();
  if (bps !== null && Date.now() - at < KEEP_MS) return Promise.resolve(bps);
  if (running) return running;
  const mine: Promise<number | null> = measure().then((found) => {
    // null: another network in the meantime
    if (running !== mine) return found;
    running = null;
    if (found !== null) noteLine(found);
    return found;
  });
  running = mine;
  return mine;
}

/** A better number, measured while a film was waiting. */
export const noteLine = (bps: number): void => useLine.setState({ bps, at: Date.now() });

function forget(): void {
  running = null;
  useLine.setState({ bps: null, at: 0 });
}

let watching = false;
function watchNetwork(): void {
  if (watching) return;
  watching = true;
  const net = (navigator as { connection?: EventTarget & { type?: string; effectiveType?: string } }).connection;
  // Chromium also reports every new guess of its own; only another kind of network counts.
  const kind = () => `${net?.type}/${net?.effectiveType}`;
  let now = kind();
  net?.addEventListener("change", () => {
    if (kind() === now) return;
    now = kind();
    forget();
  });
  window.addEventListener("online", forget);
  let left = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") left = Date.now();
    else if (left && Date.now() - left > AWAY_MS) forget();
  });
}
