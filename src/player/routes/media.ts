// Films and series through Jellyfin with the signed-in user's own token: browse, detail, search, play, progress and
// favourites. Answers are the small objects of contracts.ts; every id is checked before it goes into a Jellyfin path.
import { type Context, Hono } from "hono";
import type { z } from "zod";
import { asUser, CARD_FIELDS, has, jellyfinFail, kinds, whoOf, withSeriesLanguage } from "../as-user.ts";
import { filmOf, isMarked } from "../clips.ts";
import {
  FavoriteRequestSchema,
  type Home,
  type ItemDetail,
  LIBRARY_PAGE_SIZE,
  type LibraryPage,
  LibrarySortSchema,
  MEDIA_PREFIX,
  type NextEpisode,
  type Ok,
  PlayedRequestSchema,
  type PlayHealth,
  PlayRequestSchema,
  type PlayResponse,
  ProgressRequestSchema,
  type SearchResult,
  WarmRequestSchema,
} from "../contracts.ts";
import { encoderOf } from "../encoder.ts";
import { titleOf } from "../history.ts";
import { AT_PARAM } from "../hls-time.ts";
import { homeLists } from "../home.ts";
import { fail, type Query, readJson } from "../http.ts";
import { plainId } from "../jellyfin.ts";
import {
  type Dto,
  DtoSchema,
  dedupeByProvider,
  episodeAfter,
  isKind,
  originalLanguage,
  PlaybackInfoSchema,
  parseItems,
  QueryResultSchema,
  sourceFps,
  streamBitrate,
  tmdbIdOf,
  toCard,
  toPeople,
  toVersions,
  tracks,
  transcodeReasons,
  videoTranscodeLikely,
} from "../jellyfin-map.ts";
import { matchMedia, mediaUrl } from "../media-paths.ts";
import { isBrief } from "../runtime.ts";
import type { AppEnv, Services } from "../services.ts";
import { withTicket } from "../tickets.ts";

/** A Jellyfin item id as the player hands them out. */
export const ITEM_ID = /^[0-9a-f]{32}$/;
/** Media source and play session ids: Jellyfin's are hex (with or without dashes); nothing else goes into a URL. */
const SOURCE_ID = /^[0-9a-f]{32}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PLAY_SESSION_ID = /^[0-9a-f]{1,64}$/i;

const IMAGES = "Primary,Backdrop,Logo,Thumb";
const DETAIL_FIELDS = "Overview,OriginalTitle,Genres,People,Taglines,MediaSources,ProviderIds,RecursiveItemCount";

const SORTS: Record<z.infer<typeof LibrarySortSchema>, { SortBy: string; SortOrder: string }> = {
  added: { SortBy: "DateCreated,SortName", SortOrder: "Descending" },
  name: { SortBy: "SortName", SortOrder: "Ascending" },
  year: { SortBy: "ProductionYear,SortName", SortOrder: "Descending" },
  rating: { SortBy: "CommunityRating,SortName", SortOrder: "Descending" },
};

/** How long a stream counts as looked into, and how many are at a time: each one asks the debrid service. */
const WARM_MS = 10 * 60_000;
const WARM_AT_ONCE = 2;
const WARM_PATIENCE_MS = 4_000;
/** The same for the title's page, which only wants to know the tracks. Below the 15 s after which a browser gives up. */
const WARM_ANSWER_MS = 12_000;
/** Until it is done, or for so long. */
const patiently = (done: Promise<void>, ms: number) =>
  Promise.race([done, new Promise<void>((go) => setTimeout(go, ms).unref())]);

/** Video extensions the pass-through accepts for `stream.<ext>` (media-paths.ts), from Jellyfin's container list. */
const CONTAINER_EXT: Record<string, string> = {
  mp4: "mp4",
  m4v: "m4v",
  mov: "mov",
  mkv: "mkv",
  matroska: "mkv",
  webm: "webm",
  ts: "ts",
  mpegts: "ts",
  m2ts: "m2ts",
  avi: "avi",
};

/** An address the play route hands out must be one the pass-through will serve. */
function matchMediaUrl(url: string): boolean {
  const q = url.indexOf("?");
  return matchMedia(q < 0 ? url : url.slice(0, q), q < 0 ? "" : url.slice(q + 1)) !== undefined;
}

export function streamExt(container: string | null | undefined): string | null {
  const parts = (container ?? "")
    .toLowerCase()
    .split(",")
    .map((p) => p.trim());
  if (parts.includes("mp4")) return "mp4";
  for (const p of parts) if (CONTAINER_EXT[p]) return CONTAINER_EXT[p] ?? null;
  return null;
}

export function mediaRoutes(s: Services): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  const jf = (c: Context<AppEnv>) => asUser(s, c);
  const upstream = (c: Context<AppEnv>, err: unknown, what: string) => jellyfinFail(s, c, err, what);

  const idParam = (c: Context<AppEnv>): string | null => {
    const id = (c.req.param("id") ?? "").toLowerCase();
    return ITEM_ID.test(id) ? id : null;
  };

  const none = Promise.resolve([] as Dto[]);

  /** `user:item:version` → a stream being opened ahead of "Play", or opened a while ago */
  const warm = new Map<string, { at: number; running: boolean; done: Promise<void> }>();
  const warmKey = (c: Context<AppEnv>, id: string, source: string) =>
    `${c.get("session").userId}:${id}:${plainId(source)}`;

  routes.get("/home", async (c) => {
    try {
      const { resume, nextUp, latestFilms, latestSeries, played } = await homeLists(s, c);
      const resumeCards = resume.map((d) => toCard(d, true));
      const filmCards = latestFilms.map((d) => toCard(d, true));
      const body: Home = {
        hero: [...resumeCards, ...filmCards].find((x) => x.backdrop) ?? null,
        resume: resumeCards,
        recent: played
          .filter((d, i, all) => {
            if (!d.UserData?.LastPlayedDate) return false;
            if (resume.some((r) => r.Id === d.Id || (d.SeriesId && r.SeriesId === d.SeriesId))) return false;
            // One entry per series: its most recently played episode.
            return !d.SeriesId || all.findIndex((x) => x.SeriesId === d.SeriesId) === i;
          })
          .slice(0, 12)
          .map((d) => toCard(d)),
        nextUp: nextUp.map((d) => toCard(d, true)),
        latestFilms: filmCards,
        latestSeries: dedupeByProvider(latestSeries).map((d) => toCard(d, true)),
      };
      return c.json(body);
    } catch (err) {
      return upstream(c, err, "home");
    }
  });

  routes.get("/library/:kind", async (c) => {
    const kind = c.req.param("kind");
    if ((kind !== "films" && kind !== "series") || !has(c, kind)) return fail(c, "not-found");
    const sort = LibrarySortSchema.catch("added").parse(c.req.query("sort"));
    const start = Math.min(1_000_000, Math.max(0, Number.parseInt(c.req.query("start") ?? "0", 10) || 0));
    try {
      const raw = await jf(c).get("/Items", {
        IncludeItemTypes: kind === "films" ? "Movie" : "Series",
        Recursive: true,
        ...SORTS[sort],
        StartIndex: start,
        Limit: LIBRARY_PAGE_SIZE,
        Fields: CARD_FIELDS,
        EnableImageTypes: IMAGES,
        ImageTypeLimit: 1,
        EnableTotalRecordCount: true,
      });
      const page = QueryResultSchema.parse(raw);
      const items = kind === "series" ? dedupeByProvider(page.Items) : page.Items;
      const body: LibraryPage = {
        items: items.map((d) => toCard(d)),
        total: page.TotalRecordCount ?? items.length,
        start,
        ...(s.playing.blocks(false) ? { busy: true } : {}),
      };
      return c.json(body);
    } catch (err) {
      return upstream(c, err, "library");
    }
  });

  routes.get("/items/:id", async (c) => {
    const id = idParam(c);
    if (!id) return fail(c, "not-found");
    const api = jf(c);
    try {
      const d = DtoSchema.parse(await api.get(`/Items/${id}`, { Fields: DETAIL_FIELDS }, 20_000));
      if (!isKind(d.Type)) return fail(c, "not-found");
      const isSeries = d.Type === "Series";
      // a title of the catalogue got a lasting id with this answer
      const own = plainId(d.Id);
      const [seasons, target, titled] = await Promise.all([
        isSeries ? api.get(`/Shows/${own}/Seasons`).then((r) => parseItems(r)) : none,
        isSeries ? seriesTarget(api, own) : Promise.resolve(null),
        withSeriesLanguage(api, d),
      ]);
      const card = toCard(d, true);
      const body: ItemDetail = {
        ...card,
        tagline: d.Taglines?.[0] ?? null,
        people: toPeople(d),
        versions: isSeries ? [] : toVersions(d),
        seasons: seasons.map((x) => ({
          id: x.Id.replace(/-/g, "").toLowerCase(),
          name: x.Name ?? "",
          index: x.IndexNumber ?? null,
          played: x.UserData?.Played === true,
        })),
        resumeTicks: d.UserData?.PlaybackPositionTicks || null,
        lastVersion: isSeries ? null : s.lastPlayed.of(c.get("session").userId, d),
        runtimeTicks: d.RunTimeTicks ? Math.round(d.RunTimeTicks) : null,
        playTarget: isSeries ? (target ? toCard(target, true) : null) : null,
        originalLanguage: originalLanguage(titled),
        tmdbId: has(c, "requests") ? tmdbIdOf(d) : null,
      };
      return c.json(body);
    } catch (err) {
      return upstream(c, err, "detail");
    }
  });

  routes.get("/series/:id/episodes", async (c) => {
    const id = idParam(c);
    const season = (c.req.query("season") ?? "").toLowerCase();
    if (!id || !ITEM_ID.test(season)) return fail(c, "not-found");
    try {
      const raw = await jf(c).get(`/Shows/${id}/Episodes`, {
        SeasonId: season,
        Fields: "Overview",
        EnableImageTypes: IMAGES,
        ImageTypeLimit: 1,
      });
      return c.json({ episodes: parseItems(raw).map((d) => toCard(d, true)) });
    } catch (err) {
      return upstream(c, err, "episodes");
    }
  });

  routes.get("/series/:id/next", async (c) => {
    const id = idParam(c);
    const episode = plainId(c.req.query("episode") ?? "");
    if (!id || !ITEM_ID.test(episode)) return fail(c, "not-found");
    try {
      // from this one on, through all seasons; many more than one, for some of them are left out
      const raw = await jf(c).get(`/Shows/${id}/Episodes`, {
        StartItemId: episode,
        IsMissing: false,
        Limit: 100,
        Fields: "Overview",
        EnableImageTypes: IMAGES,
        ImageTypeLimit: 1,
      });
      const next = episodeAfter(parseItems(raw), episode, Date.now());
      return c.json({ next: next ? toCard(next, true) : null } satisfies NextEpisode);
    } catch (err) {
      return upstream(c, err, "next episode");
    }
  });

  routes.get("/search", async (c) => {
    const q = (c.req.query("q") ?? "").trim().slice(0, 80);
    const types = kinds(c, ["Movie", "Series"]);
    if (q.length < 2 || !types) return c.json({ library: [], catalog: [] } satisfies SearchResult);
    const common = { IncludeItemTypes: types, Recursive: true, Limit: 24, Fields: CARD_FIELDS };
    // Another search has begun, or the page is gone: neither Jellyfin nor the add-ons go on with this one.
    const { signal } = c.req.raw;
    const find = (SearchTerm: string, timeoutMs?: number) =>
      jf(c).list("/Items", { ...common, SearchTerm }, timeoutMs, signal);
    try {
      if (!has(c, "streaming")) {
        const library = await find(q);
        return c.json({ library: dedupeByProvider(library).map((d) => toCard(d)), catalog: [] } satisfies SearchResult);
      }
      // With Gelato, `local:` keeps its catalogue out (the library only); the plain term adds the catalogue, which
      // asks the add-ons first and takes several seconds.
      const [library, all] = await Promise.all([find(`local:${q}`), find(q, 20_000).catch(() => [] as Dto[])]);
      const known = new Set(library.map((d) => d.Id));
      const body: SearchResult = {
        library: dedupeByProvider(library).map((d) => toCard(d)),
        catalog: dedupeByProvider(all.filter((d) => !known.has(d.Id) && isKind(d.Type))).map((d) => toCard(d)),
      };
      return c.json(body);
    } catch (err) {
      if (signal.aborted) return c.json({ library: [], catalog: [] } satisfies SearchResult);
      return upstream(c, err, "search");
    }
  });

  // Jellyfin looks into a stream the first time it is asked to play it, which takes several seconds; afterwards it knows
  // it. The title's page asks for that while its user is still reading. No playback begins and no stream stays open.
  routes.post("/items/:id/warm", async (c) => {
    const id = idParam(c);
    if (!id) return fail(c, "not-found");
    const parsed = await readJson(c, WarmRequestSchema);
    if (!parsed.ok) return parsed.res;
    const ok = () => c.json({ ok: true } satisfies Ok);
    if (!has(c, "streaming")) return ok();
    const { mediaSourceId, wait } = parsed.data;
    const finished = async (w: { done: Promise<void> } | undefined) => {
      if (wait && w) await patiently(w.done, WARM_ANSWER_MS);
      return ok();
    };
    const now = s.now();
    for (const [k, w] of warm) if (!w.running && now - w.at > WARM_MS) warm.delete(k);
    const key = warmKey(c, id, mediaSourceId);
    if (warm.has(key) || [...warm.values()].filter((w) => w.running).length >= WARM_AT_ONCE)
      return finished(warm.get(key));
    const api = jf(c);
    const entry = { at: now, running: true, done: Promise.resolve() };
    warm.set(key, entry);
    entry.done = api
      .post(`/Items/${id}/PlaybackInfo`, {
        UserId: api.userId,
        MediaSourceId: mediaSourceId,
        DeviceProfile: { DirectPlayProfiles: [{ Type: "Video" }], TranscodingProfiles: [] },
        EnableDirectPlay: true,
        AutoOpenLiveStream: false,
      })
      .then(
        () => {
          entry.running = false;
        },
        (err) => {
          warm.delete(key);
          s.logger.warn("jellyfin.failed", { upstream: "jellyfin", reason: (err as Error).name, detail: "warm" });
        },
      );
    return finished(entry);
  });

  routes.post("/items/:id/play", async (c) => {
    const id = idParam(c);
    if (!id) return fail(c, "not-found");
    const parsed = await readJson(c, PlayRequestSchema);
    if (!parsed.ok) return parsed.res;
    const r = parsed.data;
    const api = jf(c);
    const session = c.get("session");
    try {
      // Being opened already: its end is nearer than that of a second look at the same stream.
      // One that hangs is not waited for.
      const running = warm.get(warmKey(c, id, r.mediaSourceId));
      if (running?.running) await patiently(running.done, WARM_PATIENCE_MS);
      // MediaSourceId always goes with the stream indexes: without it Jellyfin ignores AudioStreamIndex (spike 3d).
      const ask = async (sourceId = r.mediaSourceId) => {
        const raw = await api.post(`/Items/${id}/PlaybackInfo`, {
          UserId: api.userId,
          DeviceProfile: r.profile,
          MaxStreamingBitrate: r.maxBitrate,
          StartTimeTicks: r.startTicks ?? 0,
          MediaSourceId: sourceId,
          AudioStreamIndex: r.audioIndex,
          SubtitleStreamIndex: r.subtitleIndex,
          EnableDirectPlay: true,
          EnableDirectStream: true,
          EnableTranscoding: true,
          AllowVideoStreamCopy: true,
          AllowAudioStreamCopy: true,
          AutoOpenLiveStream: true,
        });
        const info = PlaybackInfoSchema.parse(raw);
        // The version asked for and no other: Jellyfin answers an id it does not know with whatever source it has, and
        // playing that instead would show a version the user did not pick.
        const wanted = plainId(sourceId);
        const src = info.MediaSources.find((m) => plainId(m.Id) === wanted);
        const hasVideo = src?.MediaStreams?.some((m) => m.Type === "Video");
        // Dead or placeholder stream rows come back without an error.
        const ok = src && info.PlaySessionId && hasVideo && src.Container !== "hls" && !info.ErrorCode;
        return ok ? { ...src, PlaySessionId: info.PlaySessionId as string } : undefined;
      };
      let src = await ask();
      if (!src) return fail(c, "version-unavailable");
      // A stream this short may be what a debrid service plays while it fetches the film. A file of the user's own plays.
      if (isBrief(src.RunTimeTicks) || isMarked(src)) {
        const item = DtoSchema.parse(await api.get(`/Items/${id}`));
        let last = src;
        const film = await filmOf(s, whoOf(c), item, src, async (sourceId) => {
          const next = await ask(sourceId);
          if (next) last = next;
          return next;
        });
        if (film === "not-ready") return fail(c, "version-unavailable", { detail: film });
        src = last;
      }
      const info = { PlaySessionId: src.PlaySessionId };
      const sourceId = src.Id.toLowerCase();
      if (!SOURCE_ID.test(sourceId) || !PLAY_SESSION_ID.test(info.PlaySessionId)) return fail(c, "version-unavailable");

      let url: string;
      let method: PlayResponse["method"];
      let hls = false;
      let videoTranscode = false;
      const ext = streamExt(src.Container);
      if (src.SupportsDirectPlay && ext) {
        const qs = new URLSearchParams({
          static: "true",
          mediaSourceId: sourceId,
          playSessionId: info.PlaySessionId,
          deviceId: session.deviceId,
        });
        url = `${MEDIA_PREFIX}/Videos/${id}/stream.${ext}?${qs}`;
        method = "DirectPlay";
      } else if (src.TranscodingUrl?.startsWith("/") && matchMediaUrl(mediaUrl(src.TranscodingUrl))) {
        url = mediaUrl(src.TranscodingUrl);
        hls = src.TranscodingSubProtocol === "hls";
        videoTranscode = videoTranscodeLikely(src);
        method = videoTranscode ? "Transcode" : "DirectStream";
        // A copied film's pieces are not where Jellyfin lists them (hls-time.ts).
        if (hls && !videoTranscode) url += `${url.includes("?") ? "&" : "?"}${AT_PARAM}=${(r.startTicks ?? 0) / 1e7}`;
      } else {
        return fail(c, "version-unavailable");
      }
      // An app's video player sends no token of its own: its addresses carry a ticket for this version.
      const app = c.get("app");
      const ticket = app && s.tickets.issue({ app: app.id, itemId: id, sourceId, playSessionId: info.PlaySessionId });
      const address = (to: string) => (ticket ? withTicket(to, ticket) : to);
      const body: PlayResponse = {
        playSessionId: info.PlaySessionId,
        mediaSourceId: src.Id,
        method,
        url: address(url),
        hls,
        videoTranscode,
        audio: tracks(src.MediaStreams, "Audio"),
        // Text tracks as WebVTT through the pass-through; Jellyfin's own DeliveryUrl would carry the token.
        subtitles: tracks(src.MediaStreams, "Subtitle").map((t) => ({
          ...t,
          url: t.isText ? address(`${MEDIA_PREFIX}/Videos/${id}/${sourceId}/Subtitles/${t.index}/Stream.vtt`) : null,
        })),
        audioIndex: r.audioIndex ?? src.DefaultAudioStreamIndex ?? null,
        subtitleIndex: r.subtitleIndex,
        runtimeTicks: src.RunTimeTicks ?? null,
        bitrate: streamBitrate(src, videoTranscode),
        fps: sourceFps(src),
        remote: src.Protocol === "Http" || src.IsRemote === true,
      };
      s.playing.opened(info.PlaySessionId, { encoded: videoTranscode, remote: body.remote });
      s.openers.opened(info.PlaySessionId, session);
      s.lastPlayed.opened(info.PlaySessionId, src);
      s.history.opened(info.PlaySessionId, src.RunTimeTicks ?? null);
      s.logger.info("play.start", { user: session.name, playMethod: method, transcodeReasons: transcodeReasons(src) });
      return c.json(body);
    } catch (err) {
      return upstream(c, err, "playbackinfo");
    }
  });

  // How fast Jellyfin's encoder runs for this playback, for the buffering hint ("your connection, the server or the
  // source?"). The client compares it with what it receives itself.
  routes.get("/items/:id/play-health", async (c) => {
    const id = idParam(c);
    if (!id) return fail(c, "not-found");
    const ps = c.req.query("ps") ?? "";
    const fps = Number(c.req.query("fps") ?? "");
    if (!PLAY_SESSION_ID.test(ps)) return fail(c, "bad-request", { detail: "ps" });
    try {
      const t = await encoderOf(s, c, id, ps);
      if (!t) return c.json({ transcode: null } satisfies PlayHealth);
      const speed = t.Framerate && fps > 1 && fps < 300 ? Math.round((t.Framerate / fps) * 100) / 100 : null;
      return c.json({
        transcode: {
          speed,
          reached: t.CompletionPercentage ?? null,
          videoDirect: t.IsVideoDirect === true,
          hardware: Boolean(t.HardwareAccelerationType && t.HardwareAccelerationType.toLowerCase() !== "none"),
        },
      } satisfies PlayHealth);
    } catch (err) {
      return upstream(c, err, "sessions");
    }
  });

  routes.post("/items/:id/progress", async (c) => {
    const id = idParam(c);
    if (!id) return fail(c, "not-found");
    const parsed = await readJson(c, ProgressRequestSchema);
    if (!parsed.ok) return parsed.res;
    const p = parsed.data;
    const app = c.get("app");
    if (app) s.tickets[p.event === "stop" ? "stop" : "keep"](app.id, p.playSessionId);
    const api = jf(c);
    const session = c.get("session");
    // What was watched on the way belongs to whoever brings it.
    const { userId, deviceId } = p.at === undefined ? s.openers.of(p.playSessionId, session) : session;
    // Before anything is waited for: who still looks for a piece must not start an encoder behind it.
    const run = s.runs[p.event === "stop" ? "ended" : "id"](deviceId, p.playSessionId);
    const watcher = { id: api.userId, name: session.name };
    if (p.at === undefined) s.playing.reported(p.playSessionId, p);
    else {
      try {
        const item = DtoSchema.parse(await api.get(`/Items/${id}`));
        // watched it was, also when the position is out of date by now
        if (p.event === "stop" && !p.silent) s.history.watchedOffline(watcher, item, p.positionTicks, p.at);
        if (Date.parse(item.UserData?.LastPlayedDate ?? "") > p.at) return c.json({ ok: true } satisfies Ok);
      } catch (err) {
        return upstream(c, err, "progress");
      }
    }
    const report = {
      ItemId: id,
      MediaSourceId: p.mediaSourceId,
      PlaySessionId: run,
      PositionTicks: p.positionTicks,
      IsPaused: p.isPaused,
      PlayMethod: p.method,
      AudioStreamIndex: p.audioIndex ?? undefined,
      SubtitleStreamIndex: p.subtitleIndex,
      CanSeek: true,
    };
    // Never leave a transcode running on the server after the player closed.
    const ended = () => api.del("/Videos/ActiveEncodings", { deviceId, playSessionId: run }).catch(() => null);
    // Somebody else has signed in from another tab since (openers.ts): nothing of it is theirs.
    if (userId !== session.userId) {
      if (p.event === "stop") await ended();
      return c.json({ ok: true } satisfies Ok);
    }
    const path =
      p.event === "start"
        ? "/Sessions/Playing"
        : p.event === "stop"
          ? "/Sessions/Playing/Stopped"
          : "/Sessions/Playing/Progress";
    try {
      if (!p.silent) {
        await api.post(path, report);
        s.lastPlayed.reported(api.userId, id, p.playSessionId, p.event);
      }
      if (p.event === "stop") await ended();
      const play = p.silent || p.at !== undefined ? null : s.history.reported(watcher, id, p);
      if (play) {
        // Its name, for the history. Without an answer the controller brings the playback in a few minutes.
        const title = await api.get(`/Items/${id}`, {}, 5_000).then(
          (d) => titleOf(DtoSchema.parse(d)),
          () => null,
        );
        if (title) s.history.watched(watcher, { ...play, title });
      }
      return c.json({ ok: true } satisfies Ok);
    } catch (err) {
      return upstream(c, err, "progress");
    }
  });

  // A Jellyfin favourite. With the feature `keep` the controller's favourites job also downloads it; without, it is a
  // plain favourite, which still works.
  routes.post("/items/:id/favorite", async (c) => {
    const id = idParam(c);
    if (!id) return fail(c, "not-found");
    const parsed = await readJson(c, FavoriteRequestSchema);
    if (!parsed.ok) return parsed.res;
    const api = jf(c);
    try {
      if (parsed.data.on) await api.post(`/UserFavoriteItems/${id}`);
      else await api.del(`/UserFavoriteItems/${id}`, { userId: api.userId });
      return c.json({ ok: true } satisfies Ok);
    } catch (err) {
      return upstream(c, err, "favorite");
    }
  });

  // Watched or not, for this user. Jellyfin does it for every episode of a season or series, forgets the resume points
  // and tells its other apps. It is no playback: nothing is reported as played.
  routes.post("/items/:id/played", async (c) => {
    const id = idParam(c);
    if (!id) return fail(c, "not-found");
    const parsed = await readJson(c, PlayedRequestSchema);
    if (!parsed.ok) return parsed.res;
    const api = jf(c);
    try {
      const { Type } = DtoSchema.parse(await api.get(`/Items/${id}`));
      if (!isKind(Type) && Type !== "Season") return fail(c, "not-found");
      if (parsed.data.on) await api.post(`/UserPlayedItems/${id}`);
      // as long as `post` waits: a long series is many episodes
      else await api.del(`/UserPlayedItems/${id}`, { userId: api.userId }, 30_000);
      return c.json({ ok: true } satisfies Ok);
    } catch (err) {
      return upstream(c, err, "played");
    }
  });

  return routes;
}

/** "Play" on a series: the next-up episode, else the first one. */
async function seriesTarget(api: { get: (path: string, query?: Query) => Promise<unknown> }, seriesId: string) {
  const next = parseItems(await api.get("/Shows/NextUp", { SeriesId: seriesId, Limit: 1, Fields: "Overview" }))[0];
  if (next) return next;
  return parseItems(await api.get(`/Shows/${seriesId}/Episodes`, { Limit: 1, Fields: "Overview" }))[0] ?? null;
}
