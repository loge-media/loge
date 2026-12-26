// Films to take along (docs/player.md §2.4.6): what a title can be loaded as, the user's downloads, and their files with
// `Range`, so that a line that breaks costs nothing. The files also answer to an address with a ticket in it, for the
// downloader of a phone.
import { existsSync } from "node:fs";
import { type FileHandle, open, readFile } from "node:fs/promises";
import { type Context, Hono } from "hono";
import { asUser, jellyfinFail, withSeriesLanguage } from "../as-user.ts";
import { filmOf, isLessThan } from "../clips.ts";
import {
  type Download,
  type DownloadChoice,
  type DownloadOptions,
  DownloadRequestSchema,
  type Ok,
} from "../contracts.ts";
import { heightFor, QUALITY_STEPS } from "../device-profile.ts";
import type { Entry, NewDownload } from "../downloads.ts";
import { addressFor } from "../household.ts";
import { fail, readJson, UpstreamError } from "../http.ts";
import { plainId } from "../jellyfin.ts";
import {
  type Dto,
  DtoSchema,
  isKind,
  type MediaSource,
  originalLanguage,
  PlaybackInfoSchema,
  toCard,
  toVersions,
} from "../jellyfin-map.ts";
import { MEDIA_HEADERS } from "../media-paths.ts";
import { isPlaceholder } from "../runtime.ts";
import { requireSession } from "../security.ts";
import type { AppEnv, Services } from "../services.ts";
import { authOf } from "../session.ts";
import { pickAudio, resolvePrefer, suggestSubtitle, withDeviceChoice } from "../track-choice.ts";
import { ITEM_ID, streamExt } from "./media.ts";

const DOWNLOAD_ID = /^[A-Za-z0-9_-]{16}$/;
const SOURCE_ID = /^[0-9a-f]{32}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELDS = "OriginalTitle,MediaSources,ProviderIds";
/** A file smaller than this is no film, but the address of one (`.strm`). */
const REAL_BYTES = 1_000_000;
/** The index of the file and the pieces' own headers. */
const OVERHEAD = 1.02;

/** Nothing above 1080p · 8: who wants that takes the original. */
const STEPS = QUALITY_STEPS.filter((s) => s <= 8_000_000);

/** What a version can be loaded as. */
export function choicesOf(o: {
  height: number | null;
  bitrate: number | null;
  seconds: number;
  size: number | null;
  ext: string | null;
  convert: boolean;
}): DownloadChoice[] {
  const guess = o.bitrate && o.seconds ? Math.round((o.bitrate * o.seconds) / 8) : null;
  const original: DownloadChoice[] = o.ext
    ? [{ maxBitrate: null, height: o.height, bytes: o.size ?? guess, exact: o.size !== null, container: o.ext }]
    : [];
  if (!o.convert || !o.seconds) return original;
  const heightOf = (s: number) => (o.height ? Math.min(o.height, heightFor(s)) : heightFor(s));
  return [
    ...original,
    // one that is hardly smaller than the file is not worth the work; and of each picture only the smallest
    ...STEPS.filter((s) => o.bitrate === null || s < o.bitrate * 0.9)
      .filter((s, _, all) => !all.some((x) => x < s && heightOf(x) === heightOf(s)))
      .map((s) => ({
        maxBitrate: s,
        height: heightOf(s),
        bytes: Math.round(((s * o.seconds) / 8) * OVERHEAD),
        exact: false,
        container: "mp4",
      })),
  ];
}

interface Look {
  item: Dto;
  src: MediaSource;
  options: DownloadOptions;
  remote: boolean;
}

export function downloadRoutes(s: Services): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const off = (c: Context<AppEnv>) => fail(c, "unavailable", { detail: "downloads" });
  const app = (c: Context<AppEnv>) => c.get("app")?.id;

  /** The title, one version of it and what that can be loaded as; or the answer that says why not. */
  async function look(c: Context<AppEnv>, itemId: string, wanted: string | undefined): Promise<Look | Response> {
    const api = asUser(s, c);
    const session = c.get("session");
    const auth = authOf(session, addressFor(c, session.userId));
    const [may, raw] = await Promise.all([
      s.jellyfin.mayDownload(auth),
      api.get(`/Items/${itemId}`, { Fields: FIELDS }, 20_000),
    ]);
    if (!may.load) return fail(c, "forbidden", { detail: "downloads" });
    const item = DtoSchema.parse(raw);
    if (item.Type !== "Movie" && item.Type !== "Episode") return fail(c, "not-found");
    const sure = toVersions(item).filter((v) => !v.unsure);
    const film = sure.find((v) => !isPlaceholder(v.runtimeTicks, item.RunTimeTicks, item.Type));
    const sourceId = wanted ?? (film ?? sure[0])?.id;
    if (!sourceId || !SOURCE_ID.test(sourceId)) return fail(c, wanted ? "not-found" : "version-unavailable");
    // Jellyfin looks into a stream now, if it has not yet: only then the tracks and the length are known. No subtitle
    // is asked for, so none is taken out of the file.
    const open = async (id: string) => {
      const info = PlaybackInfoSchema.parse(
        await s.jellyfin.call("POST", `/Items/${plainId(item.Id)}/PlaybackInfo`, auth, {
          query: { userId: session.userId },
          body: {
            UserId: session.userId,
            MediaSourceId: id,
            SubtitleStreamIndex: -1,
            DeviceProfile: { DirectPlayProfiles: [{ Type: "Video" }], TranscodingProfiles: [] },
            EnableDirectPlay: true,
            AutoOpenLiveStream: false,
          },
          timeoutMs: 60_000,
        }),
      );
      const named = info.MediaSources.find((m) => plainId(m.Id) === plainId(id));
      return info.ErrorCode || !named?.MediaStreams?.some((m) => m.Type === "Video") ? undefined : named;
    };
    const opened = await open(sourceId);
    if (!opened) return fail(c, "version-unavailable");
    const named = await filmOf(s, c, item, opened, open);
    if (typeof named === "string") return fail(c, "version-unavailable", { detail: named });
    const src = { ...named, Size: (named.Size ?? 0) >= REAL_BYTES ? named.Size : null };
    const version = toVersions({ ...item, MediaSources: [src] })[0];
    if (!version) return fail(c, "version-unavailable");
    const language = /^(original|[a-z]{2})$/.exec(c.req.query("audio") ?? "")?.[0] ?? null;
    const prefer = withDeviceChoice(c.get("settings").language.audio, language);
    const original = originalLanguage({ ...(await withSeriesLanguage(api, item)), MediaSources: [src] });
    const remote = version.origin === "stream";
    return {
      item,
      src,
      remote,
      options: {
        mediaSourceId: version.id,
        choices: choicesOf({
          height: version.height,
          bitrate: version.bitrate,
          seconds: (src.RunTimeTicks ?? item.RunTimeTicks ?? 0) / 10_000_000,
          size: src.Size ?? null,
          ext: streamExt(src.Container),
          convert: may.convert,
        }),
        audio: version.audio,
        subtitles: version.subtitles,
        audioIndex: pickAudio(version.audio, resolvePrefer(prefer, original)),
        remote,
        suggestedSubtitle: suggestSubtitle(version.subtitles, prefer),
      },
    };
  }

  routes.get("/items/:id/downloads", async (c) => {
    if (!s.downloads.enabled) return off(c);
    const id = c.req.param("id").toLowerCase();
    if (!ITEM_ID.test(id)) return fail(c, "not-found");
    try {
      const found = await look(c, id, c.req.query("mediaSourceId"));
      return found instanceof Response ? found : c.json(found.options);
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
      const found = await look(c, r.itemId, r.mediaSourceId);
      if (found instanceof Response) return found;
      const { item, options, src } = found;
      const choice = options.choices.find((x) => x.maxBitrate === r.maxBitrate);
      if (!choice) return fail(c, "bad-request", { detail: "maxBitrate" });
      const original = r.maxBitrate === null;
      const audio = r.audioIndex == null ? options.audioIndex : r.audioIndex;
      const track = options.audio.find((t) => t.index === audio) ?? null;
      if (r.audioIndex != null && !track) return fail(c, "bad-request", { detail: "audioIndex" });
      const subtitle = options.subtitles.find((t) => t.index === r.subtitleIndex) ?? null;
      if (r.subtitleIndex >= 0 && !subtitle) return fail(c, "bad-request", { detail: "subtitleIndex" });
      const itemId = plainId(item.Id);
      const bytes = original
        ? await s.downloads.originalSize(
            session,
            addressFor(c, session.userId),
            itemId,
            options.mediaSourceId,
            choice.container,
          )
        : null;
      if (original && bytes === null) return fail(c, "version-unavailable");
      // Jellyfin has seen the film there, but by now the service has thrown it away.
      if (found.remote && bytes !== null && isLessThan(bytes, src))
        return fail(c, "version-unavailable", { detail: "not-ready" });
      const card = toCard(item);
      const want: NewDownload = {
        item: {
          id: itemId,
          kind: isKind(item.Type) ? item.Type : "Movie",
          name: card.name,
          year: card.year,
          seriesName: card.seriesName,
          season: card.season,
          episode: card.episode,
          poster: card.poster,
          runtimeTicks: src.RunTimeTicks ?? item.RunTimeTicks ?? null,
        },
        sourceId: options.mediaSourceId,
        maxBitrate: r.maxBitrate,
        height: choice.height,
        audioIndex: original ? null : audio,
        audio: original ? null : track,
        subtitle,
        // an image cannot be a file of its own
        burnIn: !original && subtitle !== null && (r.burnIn || !subtitle.isText),
        remote: found.remote,
        ext: choice.container,
        estimate: choice.bytes ?? 0,
        bytes,
      };
      s.downloads.seen(session);
      const e = await s.downloads.add(session.userId, want);
      if ("code" in e) return fail(c, e.code, "detail" in e ? { detail: e.detail } : {});
      s.logger.info("download.asked", { user: session.name, detail: `${r.maxBitrate ?? "original"}` });
      return c.json(s.downloads.shown(e, app(c)));
    } catch (err) {
      return jellyfinFail(s, c, err, "download");
    }
  });

  routes.get("/downloads", (c) => {
    const session = c.get("session");
    s.downloads.seen(session);
    const downloads: Download[] = s.downloads.list(session.userId).map((e) => s.downloads.shown(e, app(c)));
    return c.json({ downloads });
  });

  const own = (c: Context<AppEnv>, id: string): Entry | null =>
    DOWNLOAD_ID.test(id) ? s.downloads.get(c.get("session").userId, id) : null;

  routes.get("/downloads/:id", (c) => {
    s.downloads.seen(c.get("session"));
    const e = own(c, c.req.param("id"));
    return e ? c.json(s.downloads.shown(e, app(c))) : fail(c, "not-found");
  });

  routes.delete("/downloads/:id", (c) => {
    const e = own(c, c.req.param("id"));
    if (!e) return fail(c, "not-found");
    s.downloads.remove(e.userId, e.id);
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
  const e = DOWNLOAD_ID.test(id) ? s.downloads.get(session.userId, id) : null;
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
  const res = await s.jellyfin.media(`/Videos/${e.item.id}/${e.sourceId}/Subtitles/${e.subtitle.index}/Stream.vtt`, {
    headers: s.jellyfin.headers(session, session.token, ip),
    // taken out of the film first, which for a big one takes a while
    headerTimeoutMs: 270_000,
    signals: [c.req.raw.signal],
  });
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
  const reading = (body: ReadableStream<Uint8Array>, start: number) => counted(body, () => downloads.reading(e, start));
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
    const res = await downloads.original(
      c.get("session"),
      ip,
      { itemId: e.item.id, sourceId: e.sourceId, ext: e.ext },
      `bytes=${start}-${end}`,
      signals,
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
