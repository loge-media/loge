// Times the line between this device and the server (docs/player.md §2.7e). A few bytes are timed before the first "Play",
// mostly while the title's page is being read and once its pictures are there. Kept in memory for a while, and forgotten
// when the device changes networks.
import { SPEED_MAX_BYTES } from "../../../../src/player/contracts.ts";
import { longEnough, nextSize, type Sample, speedOf, useLine } from "./line.ts";

/** One answer at a time, each bigger than the last and made to fit the line: a very slow one gets no second. */
const FIRST_BYTES = 64 * 1024;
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
    for (let size = FIRST_BYTES; ; size = nextSize(size, bps)) {
      const r = await timed(size, signal);
      bps = r.bps ?? bps;
      if (r.enough || size >= SPEED_MAX_BYTES) break;
    }
  } catch {
    // whatever is known so far
  }
  return bps;
}

let running: Promise<number | null> | null = null;

/** When a page was left whose pictures were still on their way: a number timed right after that counts once only. */
let leftPictures = Number.NEGATIVE_INFINITY;
const COMPANY_MS = 3_000;

/** The line's speed: as known, or measured now. */
export function lineSpeed(): Promise<number | null> {
  watchNetwork();
  const { bps, at } = useLine.getState();
  if (bps !== null && Date.now() - at < KEEP_MS) return Promise.resolve(bps);
  if (running) return running;
  const alone = performance.now() - leftPictures > COMPANY_MS;
  const mine: Promise<number | null> = measure().then((found) => {
    // null: another network in the meantime
    if (running !== mine) return found;
    running = null;
    if (found !== null) useLine.setState({ bps: found, at: alone ? Date.now() : 0 });
    return found;
  });
  running = mine;
  return mine;
}

/** No picture has arrived for this long: the page has what it needs. */
const QUIET_MS = 300;
/** WebKit leaves some lazy pictures alone although they are in view, so they are not waited for longer than this. */
const LAZY_MS = 1_000;
const TRIES = 3;

let lastPicture = 0;
let watchingPictures = false;
function watchPictures(): void {
  if (watchingPictures || typeof PerformanceObserver === "undefined") return;
  watchingPictures = true;
  new PerformanceObserver((list) => {
    for (const e of list.getEntries() as PerformanceResourceTiming[])
      if (e.initiatorType === "img") lastPicture = Math.max(lastPicture, e.responseEnd);
  }).observe({ type: "resource" });
}

const unfinished = () => Array.from(document.images).filter((img) => !img.complete);

/** Whether a picture is on its way, `since` something last happened. A lazy one out of view may never be asked for. */
function picturesLoading(since: number): boolean {
  const lazyToo = performance.now() - since < LAZY_MS;
  return unfinished().some((img) => {
    if (img.loading !== "lazy") return true;
    const r = img.getBoundingClientRect();
    return lazyToo && r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
  });
}

const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

/**
 * Times the line for a page that is being read: when its pictures are through, for they share the line and make it look
 * several times slower. A picture that came in between is a reason to time it again; the best number counts, because
 * company only ever makes it smaller. "Play" does not wait for this: it calls `lineSpeed`.
 *
 * Returns what stops it when the page is left. That also stops the page's pictures: Chromium goes on loading them, and
 * then "Play" has to time the line in their company. WebKit cannot be stopped, so what "Play" times then is not kept.
 */
export function timeWhenQuiet(): () => void {
  let left = false;
  let pictures: HTMLImageElement[] = [];
  const run = async () => {
    watchNetwork();
    watchPictures();
    const known = useLine.getState();
    if (known.bps !== null && Date.now() - known.at < KEEP_MS) return;
    let best = 0;
    for (let i = 0; i < TRIES; i++) {
      const began = performance.now();
      const since = () => Math.max(began, lastPicture);
      while (picturesLoading(since()) || performance.now() - since() < QUIET_MS) {
        pictures = unfinished();
        await sleep(50);
        if (left) return;
      }
      const from = performance.now();
      const bps = await (i === 0 ? lineSpeed() : measure());
      if (left) return;
      if (i > 0 && bps !== null && bps > best) noteLine(bps);
      best = Math.max(best, bps ?? 0);
      await sleep(QUIET_MS);
      if (left || lastPicture < from) return;
    }
  };
  void run();
  return () => {
    left = true;
    for (const img of pictures) {
      if (img.isConnected || img.complete) continue;
      leftPictures = performance.now();
      img.removeAttribute("srcset");
      img.removeAttribute("src");
    }
  };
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
