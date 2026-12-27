// Films to take along (docs/player.md §2.4.6): what a title can be loaded as, the user's downloads, and their files with
// `Range`, so that a line that breaks costs nothing. The files also answer to an address with a ticket in it, for the
// downloader of a phone.
import { existsSync } from "node:fs";
import { type FileHandle, open, readFile } from "node:fs/promises";
import { type Context, Hono } from "hono";
import { jellyfinFail, whoOf } from "../as-user.ts";
import { type Download, DownloadRequestSchema, type Ok } from "../contracts.ts";
import { look, type Refused, STEPS, wanted } from "../download-look.ts";
import type { Entry } from "../downloads.ts";
import { addressFor } from "../household.ts";
import { fail, readJson, UpstreamError } from "../http.ts";
import { MEDIA_HEADERS } from "../media-paths.ts";
import { requireSession } from "../security.ts";
import type { AppEnv, Services } from "../services.ts";
import { authOf } from "../session.ts";
import { ITEM_ID } from "./media.ts";

const DOWNLOAD_ID = /^[A-Za-z0-9_-]{16}$/;

/** Who wants a download: an app's device, or a browser's sign-in. Both end with signing out (security.ts). */
const deviceOf = (c: Context<AppEnv>): string => c.get("app")?.id ?? c.get("session").deviceId;

export function downloadRoutes(s: Services): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const off = (c: Context<AppEnv>) => fail(c, "unavailable", { detail: "downloads" });
  const app = (c: Context<AppEnv>) => c.get("app")?.id;
  const refused = (c: Context<AppEnv>, { code, detail }: Refused) => fail(c, code, detail ? { detail } : {});

  routes.get("/items/:id/downloads", async (c) => {
    if (!s.downloads.enabled) return off(c);
    const id = c.req.param("id").toLowerCase();
    if (!ITEM_ID.test(id)) return fail(c, "not-found");
    try {
      const language = /^(original|[a-z]{2})$/.exec(c.req.query("audio") ?? "")?.[0] ?? null;
      const want = { itemId: id, mediaSourceId: c.req.query("mediaSourceId"), language };
      const found = await look(s, whoOf(c), c.get("settings"), want);
      return "code" in found ? refused(c, found) : c.json(found.options);
    } catch (err) {
      return jellyfinFail(s, c, err, "download options");
    }
  });

  routes.post("/downloads", async (c) => {
    if (!s.downloads.enabled) return off(c);
    const parsed = await readJson(c, DownloadRequestSchema);
    if (!parsed.ok) return parsed.res;
    const r = parsed.data;
    const session = c.get("session");
    try {
      const who = whoOf(c);
      const found = await look(s, who, c.get("settings"), { ...r, language: r.audioLanguage ?? null });
      if ("code" in found) return refused(c, found);
      const { options } = found;
      const known = !options.pending;
      // The film may have arrived since the sizes were guessed, and be smaller than that.
      const guessed = found.convert && options.remote && STEPS.some((x) => x === r.maxBitrate);
      if (!guessed && !options.choices.some((x) => x.maxBitrate === r.maxBitrate))
        return fail(c, "bad-request", { detail: "maxBitrate" });
      if (known && r.audioIndex != null && !options.audio.some((t) => t.index === r.audioIndex))
        return fail(c, "bad-request", { detail: "audioIndex" });
      if (known && r.subtitleIndex >= 0 && !options.subtitles.some((t) => t.index === r.subtitleIndex))
        return fail(c, "bad-request", { detail: "subtitleIndex" });
      const want = await wanted(s, who, found, { ...r, audioIndex: r.audioIndex ?? null });
      if ("code" in want) return refused(c, want);
      s.downloads.seen(session);
      const e = await s.downloads.add(session.userId, want, deviceOf(c));
      if ("code" in e) return fail(c, e.code, "detail" in e ? { detail: e.detail } : {});
      s.logger.info("download.asked", {
        user: session.name,
        detail: `${r.maxBitrate ?? "original"}${known ? "" : " waits for the debrid service"}`,
      });
      return c.json(s.downloads.shown(e, app(c)));
    } catch (err) {
      return jellyfinFail(s, c, err, "download");
    }
  });

  routes.get("/downloads", (c) => {
    const session = c.get("session");
    s.downloads.seen(session);
    const downloads: Download[] = s.downloads
      .list(session.userId, deviceOf(c))
      .map((e) => s.downloads.shown(e, app(c)));
    return c.json({ downloads });
  });

  const own = (c: Context<AppEnv>, id: string): Entry | null =>
    DOWNLOAD_ID.test(id) ? s.downloads.get(c.get("session").userId, id, deviceOf(c)) : null;

  routes.get("/downloads/:id", (c) => {
    s.downloads.seen(c.get("session"));
    const e = own(c, c.req.param("id"));
    return e ? c.json(s.downloads.shown(e, app(c))) : fail(c, "not-found");
  });

  routes.delete("/downloads/:id", (c) => {
    const e = own(c, c.req.param("id"));
    if (!e) return fail(c, "not-found");
    s.downloads.remove(e.userId, e.id, deviceOf(c));
    return c.json({ ok: true } satisfies Ok);
  });

  routes.get("/downloads/:id/:what{file|subtitle\\.vtt}", (c) => send(s, c, c.req.param("id"), c.req.param("what")));

  return routes;
}

/** `/jf/t/<ticket>/downloads/<id>/…`: the same files, for whoever only takes an address. */
export function downloadTickets(s: Services): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const session = requireSession(s);
  routes.get("/:ticket/downloads/:id/:what{file|subtitle\\.vtt}", async (c) => {
    const { ticket, id, what } = c.req.param();
    const settings = s.settings.current();
    if (!settings) return c.body(null, 503);
    c.set("settings", settings);
    c.set("ticket", s.downloads.ticketFor(ticket, id));
    let res: Response | undefined;
    const denied = await session(c, async () => {
      res = await send(s, c, id, what);
    });
    return res ?? denied ?? c.body(null, 502);
  });
  return routes;
}

/** One range of bytes, or null when the whole file is meant: none asked for, several, or one that makes no sense. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | "none" | null {
  const m = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header?.trim() ?? "");
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) {
    const last = Number(m[2]);
    return last === 0 ? "none" : { start: Math.max(0, size - last), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (m[2] && Number(m[2]) < start) return null;
  return start >= size ? "none" : { start, end };
}

async function send(s: Services, c: Context<AppEnv>, id: string, what: string): Promise<Response> {
  const session = c.get("session");
  const e = DOWNLOAD_ID.test(id) ? s.downloads.get(session.userId, id, deviceOf(c)) : null;
  if (!e) return fail(c, "not-found");
  const ip = addressFor(c, session.userId);
  try {
    // the title, or loading anything at all, may have been taken away from this user since
    const [title, may] = await Promise.all([
      s.access.allowed(session, ip, e.item.id),
      s.jellyfin.mayDownload(authOf(session, ip)),
    ]);
    if (!title) return fail(c, "not-found");
    if (!may.load) return fail(c, "forbidden", { detail: "downloads" });
    return what === "file" ? await sendFile(s, c, e, ip) : await sendSubtitle(s, c, e, ip);
  } catch (err) {
    return jellyfinFail(s, c, err, "download file");
  }
}

/** Asks Jellyfin for an original, and once more when the stream has a new id by now: for the old one it has only errors. */
async function ofOriginal(s: Services, c: Context<AppEnv>, e: Entry, ip: string, ask: () => Promise<Response>) {
  const before = e.sourceId;
  const res = await ask();
  if (res.ok || res.status === 401 || res.status === 403 || res.status === 416) return res;
  // a phone asks for several parts at a time: the first of them that comes here finds it for all
  if (e.sourceId === before) await s.downloads.findAgain(c.get("session"), ip, e).catch(() => null);
  if (e.sourceId === before) return res;
  await res.body?.cancel();
  return ask();
}

async function sendSubtitle(s: Services, c: Context<AppEnv>, e: Entry, ip: string): Promise<Response> {
  if (!e.subtitle?.isText || e.burnIn) return fail(c, "not-found");
  if (e.maxBitrate !== null) {
    const path = s.downloads.subtitlePath(e);
    if (!path) return fail(c, "not-found", { detail: "not-ready" });
    for (const [k, v] of Object.entries(MEDIA_HEADERS)) c.header(k, v);
    c.header("Content-Type", "text/vtt; charset=utf-8");
    return c.body(await readFile(path, "utf8"));
  }
  const session = c.get("session");
  const { index } = e.subtitle;
  const res = await ofOriginal(s, c, e, ip, () =>
    s.jellyfin.media(`/Videos/${e.item.id}/${e.sourceId}/Subtitles/${index}/Stream.vtt`, {
      headers: s.jellyfin.headers(session, session.token, ip),
      // taken out of the film first, which for a big one takes a while
      headerTimeoutMs: 270_000,
      signals: [c.req.raw.signal],
    }),
  );
  if (res.status !== 200) {
    await res.body?.cancel();
    throw new UpstreamError("jellyfin", "status", res.status);
  }
  for (const [k, v] of Object.entries(MEDIA_HEADERS)) c.header(k, v);
  c.header("Content-Type", "text/vtt; charset=utf-8");
  return res.body ? c.body(res.body) : c.body(null, 502);
}

async function sendFile(s: Services, c: Context<AppEnv>, e: Entry, ip: string): Promise<Response> {
  if (e.state !== "ready" || e.bytes === null) return fail(c, "not-found", { detail: "not-ready" });
  const { downloads } = s;
  const size = e.bytes;
  const shown = downloads.shown(e);
  const asked = c.req.header("range");
  const ifRange = c.req.header("if-range")?.trim();
  const ended = c.get("app")?.ended;
  const signals = [c.req.raw.signal, ...(ended ? [ended] : [])];
  const reading = (body: ReadableStream<Uint8Array>, start: number) =>
    counted(body, () => downloads.reading(e, start, deviceOf(c)));
  /** Only for an answer that is sure: Hono would keep these headers for an error too. */
  const answer = (etag: string | null, range: ReturnType<typeof parseRange>, body: ReadableStream | null) => {
    for (const [k, v] of Object.entries(MEDIA_HEADERS)) c.header(k, v);
    c.header("Accept-Ranges", "bytes");
    if (etag) c.header("ETag", etag);
    // Not `no-store`: a browser would throw away what it has when the line breaks.
    c.header("Cache-Control", "private, no-cache");
    if (range === "none") {
      c.header("Content-Range", `bytes */${size}`);
      return c.body(null, 416);
    }
    const { start, end } = range ?? { start: 0, end: size - 1 };
    c.header("Content-Type", shown.contentType);
    c.header(
      "Content-Disposition",
      `attachment; filename="${shown.fileName.replace(/[^\x20-\x7e]|["\\%]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(shown.fileName).replace(/['()*]/g, (x) => `%${x.charCodeAt(0).toString(16).toUpperCase()}`)}`,
    );
    c.header("Content-Length", String(end - start + 1));
    if (range) c.header("Content-Range", `bytes ${start}-${end}/${size}`);
    const status = range ? 206 : 200;
    return body ? c.body(body, status) : c.body(null, status);
  };

  if (e.maxBitrate !== null) {
    const etag = `"${e.id}-${size}"`;
    const range = parseRange(ifRange === undefined || ifRange === etag ? asked : undefined, size);
    if (c.req.method === "HEAD" || range === "none") return answer(etag, range, null);
    const path = downloads.path(e);
    if (!existsSync(path)) return fail(c, "not-found");
    const { start, end } = range ?? { start: 0, end: size - 1 };
    return answer(etag, range, reading(fileBody(path, start, end, signals), start));
  }

  // An original is not ours: another file may be in its place by now, even one of the same size. Its date tells, where
  // there is one; a HEAD does not ask for it, and so has no ETag.
  const first = parseRange(asked, size);
  if (c.req.method === "HEAD" || first === "none") return answer(null, first, null);
  const original = async (range: { start: number; end: number } | null) => {
    const { start, end } = range ?? { start: 0, end: size - 1 };
    const res = await ofOriginal(s, c, e, ip, () =>
      downloads.original(
        c.get("session"),
        ip,
        { itemId: e.item.id, sourceId: e.sourceId, ext: e.ext },
        `bytes=${start}-${end}`,
        signals,
      ),
    );
    // A source that cannot start in the middle, or gives something else: better an error than a broken film.
    const part = res.status === 206 && res.headers.get("content-range") === `bytes ${start}-${end}/${size}`;
    const whole = res.status === 200 && end - start + 1 === size && Number(res.headers.get("content-length")) === size;
    if (!res.body || !(part || whole)) {
      await res.body?.cancel();
      if (res.status === 401 || res.status === 404) throw new UpstreamError("jellyfin", "status", res.status);
      return null;
    }
    const date = Date.parse(res.headers.get("last-modified") ?? "");
    return { body: res.body, start, etag: `"${e.id}-${size}${date ? `-${date}` : ""}"` };
  };
  let found = await original(first);
  let range = first;
  if (found && first && ifRange !== undefined && ifRange !== found.etag) {
    await found.body.cancel();
    range = null;
    found = await original(null);
  }
  if (!found) return fail(c, "version-unavailable");
  return answer(found.etag, range, reading(found.body, found.start));
}

const CHUNK = 256 * 1024;

/** The bytes from `start` to `end` of a file, which is opened when the first of them is wanted: an answer nobody reads leaves nothing open. */
function fileBody(path: string, start: number, end: number, signals: AbortSignal[]): ReadableStream<Uint8Array> {
  let file: FileHandle | null = null;
  let at = start;
  let gone = false;
  const over = async () => {
    gone = true;
    const f = file;
    file = null;
    await f?.close();
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(ctl) {
        try {
          for (const s of signals) s.throwIfAborted();
          file ??= await open(path, "r");
          if (gone) return over();
          const chunk = new Uint8Array(Math.min(CHUNK, end + 1 - at));
          const { bytesRead } = await file.read(chunk, 0, chunk.length, at);
          // cut off meanwhile: the connection must not look as if the file was through
          if (!bytesRead) throw new Error("file cut off");
          at += bytesRead;
          ctl.enqueue(chunk.subarray(0, bytesRead));
          if (at <= end) return;
          await over();
          ctl.close();
        } catch (err) {
          await over();
          ctl.error(err);
        }
      },
      cancel: over,
    },
    { highWaterMark: 0 },
  );
}

/** The same bytes, with a word about each that went out, and when it is over; `start` is called with the first. */
function counted(
  body: ReadableStream<Uint8Array>,
  start: () => { sent: (bytes: number) => void; done: () => void },
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let note: ReturnType<typeof start> | null = null;
  return new ReadableStream<Uint8Array>(
    {
      async pull(ctl) {
        note ??= start();
        try {
          const next = await reader.read();
          if (!next.done) {
            note.sent(next.value.byteLength);
            return ctl.enqueue(next.value);
          }
          note.done();
          ctl.close();
        } catch (err) {
          note.done();
          ctl.error(err);
        }
      },
      cancel(reason) {
        note?.done();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}
