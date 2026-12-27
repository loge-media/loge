// Whether the server can be reached at all while a film waits (docs/player.md §2.7e). A server that restarts or sleeps
// is no slow line, and no other version helps.
import { ApiError, api } from "../../lib/api.ts";

/** Behind a film that fills the line, even a small answer takes a while. */
const PATIENCE_MS = 6_000;
const AGAIN_MS = 3_000;
/** How long after a server is back a film that still does not open is asked for again. */
export const SETTLES_MS = 60_000;

/** No answer, or a proxy's in place of it. Whatever Loge's server says itself, it is there. */
const isAway = (err: unknown): boolean =>
  err instanceof ApiError && !err.upstream && (err.code === "network" || [502, 503, 504].includes(err.status));

/**
 * Who does not answer: Loge's server, Jellyfin behind it, or nobody of them (null). `/api/health` waits for Jellyfin and
 * may be late; that alone says nothing.
 */
export async function whoIsAway(): Promise<"loge" | "jellyfin" | null> {
  const [loge, jellyfin] = await Promise.all([
    api.live({ timeoutMs: PATIENCE_MS }).then(() => false, isAway),
    api.health({ timeoutMs: PATIENCE_MS }).then(
      (h) => h.configured && !h.jellyfin,
      () => false,
    ),
  ]);
  return loge ? "loge" : jellyfin ? "jellyfin" : null;
}

/**
 * Until the server is back. Answers whether it was away at all, and calls `onAway` once it is known to be; `given` up when
 * nobody waits any more.
 */
export async function untilBack(given: () => boolean, onAway?: () => void): Promise<boolean> {
  let was = false;
  while (!given() && (await whoIsAway())) {
    if (given()) break;
    if (!was) onAway?.();
    was = true;
    await new Promise((go) => window.setTimeout(go, AGAIN_MS));
  }
  return was;
}

/** What the film's own address answers, for a <video> says only that it failed. Null: nothing. */
export async function mediaStatus(url: string): Promise<number | null> {
  const ask = new AbortController();
  const timer = window.setTimeout(() => ask.abort(), PATIENCE_MS);
  try {
    return (await fetch(url, { headers: { Range: "bytes=0-0" }, signal: ask.signal })).status;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
    ask.abort(); // the status was all
  }
}
