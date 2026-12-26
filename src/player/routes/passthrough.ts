// `/jf/*`: the few Jellyfin paths a browser loads (images, streams, HLS playlists and segments, WebVTT), through the
// player (docs/player.md §0.3 D2). The raw request path must match the allowlist in media-paths.ts, and the upstream
// path is rebuilt from that match. A signed-in session is required, because Jellyfin itself checks nothing on images,
// static streams and subtitles. The player adds the session's token as a header; the browser's cookies never go on,
// and no token comes back: playlists are rewritten without `ApiKey`, and only a short list of headers is passed.
import type { Context, MiddlewareHandler } from "hono";
import { encoderOf } from "../encoder.ts";
import { addressFor } from "../household.ts";
import { UpstreamError } from "../http.ts";
import { plainId } from "../jellyfin.ts";
import { MEDIA_HEADERS, MEDIA_TYPES, type MediaMatch, matchMedia, stripPlaylist } from "../media-paths.ts";
import { endSession, requireSession } from "../security.ts";
import type { AppEnv, Services } from "../services.ts";
import { splitTicket, ticketFits } from "../tickets.ts";

const FORWARD_REQUEST = ["range", "if-range", "if-none-match", "if-modified-since", "accept"];
const PASS_STATUS = new Set([200, 206, 304, 404, 416]);
/** Nobody waits longer for the next seconds of a film. */
const PIECE_MAX_MS = 5 * 60_000;
/** A playlist is a few kilobytes; anything far bigger is not one. */
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;

/** The request line's path and query, undecoded: Node's own `url` where there is one, else the Request URL. */
export function rawTarget(c: Context): { path: string; query: string } {
  const incoming = (c.env as { incoming?: { url?: string } } | undefined)?.incoming?.url;
  let target = incoming?.startsWith("/") ? incoming : "";
  if (!target) {
    const u = new URL(c.req.raw.url);
    target = `${u.pathname}${u.search}`;
  }
  const q = target.indexOf("?");
  return q < 0 ? { path: target, query: "" } : { path: target.slice(0, q), query: target.slice(q + 1) };
}

/** The body as text, or null (and the rest cancelled) once it passes `max` bytes. */
export async function readCapped(res: Response, max: number): Promise<string | null> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const withMediaHeaders = (c: Context) => {
  for (const [k, v] of Object.entries(MEDIA_HEADERS)) c.header(k, v);
};

function empty(c: Context, status: 403 | 404 | 405 | 502 | 503 | 504): Response {
  withMediaHeaders(c);
  return c.body(null, status);
}

/** The handler for `/jf/*`, mounted for every method so anything but GET and HEAD gets a plain 405. */
export function passthrough(s: Services): MiddlewareHandler<AppEnv> {
  const session = requireSession(s);
  const patience = s.mediaPatienceMs;

  return async (c) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      c.header("Allow", "GET, HEAD");
      return empty(c, 405);
    }
    const { path, query } = rawTarget(c);
    const own = splitTicket(path);
    const match = matchMedia(own?.path ?? path, query);
    if (!match) return empty(c, 404);
    if (own) {
      const ticket = s.tickets.use(own.ticket);
      if (ticket && !ticketFits(ticket, match)) return empty(c, 404);
      c.set("ticket", ticket?.app ?? null);
    }
    const settings = s.settings.current();
    if (!settings) return empty(c, 503);
    c.set("settings", settings);
    withMediaHeaders(c);
    let res: Response | undefined;
    const denied = await session(c, async () => {
      res = await forward(c, match);
    });
    return res ?? denied ?? empty(c, 502);
  };

  /**
   * For a piece of a film Jellyfin converts: a slow server may need longer than the usual patience until the first one is
   * there, longer still with two films at once. As long as the encoder gets on in the film, the wait goes on.
   */
  function whileItWorks(c: Context<AppEnv>, match: MediaMatch) {
    const began = Date.now();
    let signAt = began;
    let at: number | undefined;
    const playSessionId = new URLSearchParams(match.query).get("PlaySessionId") ?? "";
    const look = patience / 3;
    return {
      headerTimeoutMs: look,
      more: async () => {
        const t = await encoderOf(s, c, plainId(match.itemId), playSessionId).catch(() => null);
        const now = Date.now();
        const reached = t?.CompletionPercentage ?? -1;
        // The first look only says where it is. Backwards is a new encoder, after a jump.
        if (at !== undefined && reached !== at) signAt = now;
        at = reached;
        const left = Math.min(signAt + patience, began + PIECE_MAX_MS) - now;
        return left > 0 ? Math.min(look, left) : 0;
      },
    };
  }

  async function forward(c: Context<AppEnv>, match: MediaMatch): Promise<Response> {
    const session = c.get("session");
    const app = c.get("app");
    const ip = addressFor(c, session.userId);
    const headers: Record<string, string> = {
      Authorization: s.jellyfin.authorization(session, session.token),
      // Node's fetch would ask for gzip and hand over the decoded body with the encoded length; a range of a film
      // has to be the bytes Jellyfin counted, so ask for them as they are.
      "Accept-Encoding": "identity",
    };
    if (ip !== "unknown") headers["X-Forwarded-For"] = ip;
    for (const name of FORWARD_REQUEST) {
      const v = c.req.header(name);
      if (v !== undefined && v.length < 1024) headers[name] = v;
    }
    // Posters and faces stay open to every signed-in user: they say no more than the catalogue does.
    if (match.kind !== "image") {
      try {
        if (!(await s.access.allowed(session, ip, match.itemId))) return empty(c, 404);
      } catch (err) {
        if (!(err instanceof UpstreamError)) throw err;
        if (err.status === 401) return endSession(s, c);
        if (err.status === 403) return empty(c, 403);
        return empty(c, err.kind === "timeout" ? 504 : 502);
      }
    }
    const target = `${match.path}${match.query ? `?${match.query}` : ""}`;
    let upstream: Response;
    try {
      upstream = await s.jellyfin.media(target, {
        method: c.req.method,
        headers,
        ...(match.kind === "segment" ? whileItWorks(c, match) : { headerTimeoutMs: patience }),
        // signing an app out also ends the film it is playing
        signals: [c.req.raw.signal, ...(app ? [app.ended] : [])],
      });
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      return empty(c, err.kind === "timeout" ? 504 : 502);
    }

    if (upstream.status === 401) {
      await upstream.body?.cancel();
      return endSession(s, c);
    }
    if (!PASS_STATUS.has(upstream.status)) {
      await upstream.body?.cancel();
      s.logger.warn("media.failed", { upstream: "jellyfin", upstreamStatus: upstream.status, reason: match.kind });
      return empty(c, upstream.status === 403 ? 403 : 502);
    }

    const type = upstream.headers.get("content-type") ?? "";
    c.header("Content-Type", MEDIA_TYPES[match.kind].test(type) ? type : "application/octet-stream");
    for (const name of ["Content-Range", "Accept-Ranges", "ETag", "Last-Modified"]) {
      const v = upstream.headers.get(name);
      if (v) c.header(name, v);
    }
    if (match.kind === "image") c.header("Cache-Control", "private, max-age=604800");
    else {
      const cc = upstream.headers.get("cache-control");
      c.header("Cache-Control", cc ? cc.replace(/\bpublic\b/gi, "private") : "no-store");
    }
    const status = upstream.status as 200 | 206 | 304 | 404 | 416;

    if (match.kind === "playlist") {
      if (c.req.method === "HEAD" || status !== 200) {
        // The length of the original playlist is not the length of the rewritten one.
        await upstream.body?.cancel();
        return c.body(null, status);
      }
      // Playlists carry the user's token on every line (spike 3b); they are read whole and rewritten, up to a cap
      // that also holds for an answer without a length.
      if (Number(upstream.headers.get("content-length") ?? "0") > MAX_PLAYLIST_BYTES) {
        await upstream.body?.cancel();
        return empty(c, 502);
      }
      const raw = await readCapped(upstream, MAX_PLAYLIST_BYTES);
      if (raw === null) {
        s.logger.warn("media.failed", { upstream: "jellyfin", reason: "playlist-too-large" });
        return empty(c, 502);
      }
      const text = stripPlaylist(raw);
      c.header("Content-Length", String(Buffer.byteLength(text)));
      return c.body(text, 200);
    }

    // A body that came compressed anyway was decoded by fetch, so the upstream length is not its length any more.
    const length = upstream.headers.get("content-length");
    if (length && !upstream.headers.has("content-encoding")) c.header("Content-Length", length);
    if (c.req.method === "HEAD" || status === 304) {
      await upstream.body?.cancel();
      return c.body(null, status);
    }
    // Streamed, never buffered: a film is gigabytes. When the browser goes away, Node cancels this body, which ends
    // the upstream request too.
    return upstream.body ? c.body(upstream.body, status) : c.body(null, status);
  }
}
