// Requests (feature `requests`, docs/player.md §2.7 and §0.3 D11): search Seerr, ask for a title, list and withdraw
// one's own requests. The Seerr user is always the one linked to the signed-in Jellyfin user; when there is none, the
// setting `requests.newRequesters` decides: import them from Jellyfin, import and let them auto-approve, or refuse.
import { type Context, Hono } from "hono";
import { z } from "zod";
import {
  type CatalogTitle,
  CreateRequestSchema,
  type MyRequest,
  type Ok,
  type PlayerSettings,
  RequestSearchSchema,
  type TvSeasonsSchema,
} from "../contracts.ts";
import { profileOf } from "../household.ts";
import { fail, readJson, UpstreamError, upstreamFail } from "../http.ts";
import { AUTO_APPROVE_BITS, availability, IMAGE_FILE, IMAGE_SIZES, type SeerrClient, toMyRequest } from "../seerr.ts";
import type { AppEnv, Services } from "../services.ts";
import { sendImage } from "./image.ts";

const USER_TTL_MS = 5 * 60_000;
/** "No Seerr user" is kept briefly: an admin may link or import the member any moment. */
const NO_USER_TTL_MS = 15_000;
const TITLE_TTL_MS = 10 * 60_000;
const MAX_LISTED = 50;
/** Title lookups at a time for the list of one's requests. */
const TITLE_CONCURRENCY = 5;

const plain = (id: string | null | undefined) => (id ?? "").replace(/-/g, "").toLowerCase();

/** Who acts in Seerr for a Jellyfin user, found once and kept for five minutes (fifteen seconds when nobody). */
class RequesterMap {
  readonly #now: () => number;
  readonly #byJellyfin = new Map<string, { at: number; seerrId: number | null }>();
  #all: { at: number; pending: Promise<Map<string, number>> } | null = null;

  constructor(now: () => number) {
    this.#now = now;
  }

  clear(): void {
    this.#byJellyfin.clear();
    this.#all = null;
  }

  async find(seerr: SeerrClient, jellyfinUserId: string): Promise<number | null> {
    const now = this.#now();
    const hit = this.#byJellyfin.get(jellyfinUserId);
    const ttl = hit?.seerrId === null ? NO_USER_TTL_MS : USER_TTL_MS;
    if (hit && now - hit.at < ttl) return hit.seerrId;
    // After a "nobody" the whole list is read again too, or the old list would say "nobody" for five minutes.
    if (!this.#all || now - this.#all.at >= ttl) {
      const pending = seerr.users().then((users) => {
        const map = new Map<string, number>();
        for (const u of users) if (u.jellyfinUserId) map.set(plain(u.jellyfinUserId), u.id);
        return map;
      });
      this.#all = { at: now, pending };
      pending.catch(() => {
        if (this.#all?.pending === pending) this.#all = null;
      });
    }
    const seerrId = (await this.#all.pending).get(jellyfinUserId) ?? null;
    this.#byJellyfin.set(jellyfinUserId, { at: now, seerrId });
    return seerrId;
  }

  remember(jellyfinUserId: string, seerrId: number): void {
    this.#byJellyfin.set(jellyfinUserId, { at: this.#now(), seerrId });
    this.#all = null;
  }
}

/** `fn` over `items` with at most `limit` running at once; results in the order of `items`. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export function requestRoutes(s: Services): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const requesters = new RequesterMap(s.now);
  const titles = new Map<string, { at: number; title: CatalogTitle | null }>();
  let seenKey: string | null = null;

  // The feature has to be on and Seerr known; the user map belongs to one Seerr, so it starts over with another.
  routes.use("*", async (c, next) => {
    const settings: PlayerSettings = c.get("settings");
    if (!settings.features.includes("requests")) return fail(c, "not-found");
    const seerr = s.seerr();
    if (!seerr || !settings.seerr) return fail(c, "unavailable", { upstream: "seerr", detail: "not-configured" });
    const key = `${settings.seerr.url}\n${settings.seerr.apiKey}`;
    if (key !== seenKey) {
      requesters.clear();
      titles.clear();
      seenKey = key;
    }
    await next();
  });

  const client = () => s.seerr() as SeerrClient;

  const upstream = (c: Context<AppEnv>, err: unknown, what: string): Response => {
    if (err instanceof z.ZodError) {
      s.logger.warn("seerr.invalid", { upstream: "seerr", detail: what });
      return fail(c, "upstream-error", { upstream: "seerr", detail: "invalid" });
    }
    if (!(err instanceof UpstreamError)) throw err;
    s.logger.warn("seerr.failed", { upstream: "seerr", reason: err.kind, detail: `${what} ${err.status ?? ""}` });
    if (err.status === 404) return fail(c, "not-found");
    // Seerr's own refusals: already requested or available, over quota, no permission.
    if (err.status === 403 || err.status === 409 || err.status === 400) {
      return fail(c, "request-refused", { upstream: "seerr", detail: String(err.status) });
    }
    return upstreamFail(c, err);
  };

  /**
   * The Seerr user for this session, made when the setting allows it (`create`); null = no requester, and then no
   * call is made on anyone's behalf (fail closed).
   */
  const requester = async (c: Context<AppEnv>, create = true): Promise<number | null> => {
    const seerr = client();
    const jellyfinUserId = c.get("session").userId;
    const profile = profileOf(c.get("settings"), jellyfinUserId);
    if (profile?.requests === false) return null;
    const found = await requesters.find(seerr, jellyfinUserId);
    if (found !== null) return found;
    const wanted = c.get("settings").requests.newRequesters;
    if (wanted === "admin" || !create) return null;
    // A profile that is to ask first does, also in a Seerr whose rights Loge does not set (household.ts `requesters`).
    const mode = profile && !profile.keep ? "import" : wanted;
    // A member's first requests often come together (a few taps); they share one import.
    let flight = importing.get(jellyfinUserId);
    if (!flight) {
      flight = importRequester(seerr, jellyfinUserId, mode, c.get("session").name).finally(() =>
        importing.delete(jellyfinUserId),
      );
      importing.set(jellyfinUserId, flight);
    }
    return flight;
  };

  const importing = new Map<string, Promise<number | null>>();

  const importRequester = async (
    seerr: SeerrClient,
    jellyfinUserId: string,
    mode: PlayerSettings["requests"]["newRequesters"],
    name: string,
  ): Promise<number | null> => {
    const created = await seerr.importFromJellyfin(jellyfinUserId);
    // Seerr answers the import with the users it made: none when the member exists already (our list was old), or
    // without ids in some versions; then look again.
    let id = created.find((u) => plain(u.jellyfinUserId) === jellyfinUserId)?.id ?? null;
    if (id === null) {
      requesters.clear();
      id = await requesters.find(seerr, jellyfinUserId);
    }
    if (id === null) return null;
    if (mode === "auto") {
      // The user's current permissions, read now and from this user: OR-ing into a guess (an import answer without
      // permissions, a user that existed already) would take away rights an admin gave. Only the user mapped to this
      // Jellyfin user gets anything.
      const current = await seerr.user(id);
      if (current.id !== id || plain(current.jellyfinUserId) !== jellyfinUserId) return null;
      const have = current.permissions ?? 0;
      if ((have & AUTO_APPROVE_BITS) !== AUTO_APPROVE_BITS) await seerr.setPermissions(id, have | AUTO_APPROVE_BITS);
    }
    requesters.remember(jellyfinUserId, id);
    s.logger.info("requests.imported", { user: name, detail: mode });
    return id;
  };

  const noRequester = (c: Context<AppEnv>) => fail(c, "request-refused", { upstream: "seerr", detail: "no-requester" });

  const titleOf = async (as: number, mediaType: "movie" | "tv", tmdbId: number): Promise<CatalogTitle | null> => {
    const key = `${mediaType}:${tmdbId}`;
    const hit = titles.get(key);
    if (hit && s.now() - hit.at < TITLE_TTL_MS) return hit.title;
    const title = await client()
      .title(as, mediaType, tmdbId)
      .catch(() => null);
    titles.set(key, { at: s.now(), title });
    if (titles.size > 2_000) titles.delete(titles.keys().next().value as string);
    return title;
  };

  const fallbackTitle = (mediaType: "movie" | "tv", tmdbId: number, status?: number | null): CatalogTitle => ({
    mediaType,
    tmdbId,
    title: "",
    year: null,
    overview: null,
    poster: null,
    availability: availability(status),
    libraryId: null,
  });

  const toMine = async (as: number, r: Awaited<ReturnType<SeerrClient["request"]>>): Promise<MyRequest | null> => {
    const mediaType = r.media?.mediaType === "tv" || r.type === "tv" ? "tv" : "movie";
    const tmdbId = r.media?.tmdbId;
    if (!tmdbId) return null;
    const title = (await titleOf(as, mediaType, tmdbId)) ?? fallbackTitle(mediaType, tmdbId, r.media?.status);
    return toMyRequest(r, title);
  };

  routes.get("/search", async (c) => {
    const q = (c.req.query("q") ?? "").trim().slice(0, 100);
    if (q.length < 2) return c.json(RequestSearchSchema.parse({ results: [] }));
    try {
      const as = await requester(c);
      if (as === null) return noRequester(c);
      return c.json({ results: await client().search(as, q) });
    } catch (err) {
      return upstream(c, err, "search");
    }
  });

  routes.get("/tv/:tmdbId", async (c) => {
    const tmdbId = Number(c.req.param("tmdbId"));
    if (!Number.isInteger(tmdbId) || tmdbId <= 0 || tmdbId > 1e9) return fail(c, "not-found");
    try {
      const as = await requester(c);
      if (as === null) return noRequester(c);
      const tv = await client().tv(as, tmdbId);
      const statusBySeason = new Map((tv.mediaInfo?.seasons ?? []).map((x) => [x.seasonNumber, x.status] as const));
      const body: z.infer<typeof TvSeasonsSchema> = {
        seasons: (tv.seasons ?? [])
          .filter((x) => x.seasonNumber > 0)
          .map((x) => ({
            number: x.seasonNumber,
            episodes: x.episodeCount ?? 0,
            availability: availability(statusBySeason.get(x.seasonNumber)),
          })),
      };
      return c.json(body);
    } catch (err) {
      return upstream(c, err, "tv");
    }
  });

  routes.post("/", async (c) => {
    const parsed = await readJson(c, CreateRequestSchema);
    if (!parsed.ok) return parsed.res;
    const r = parsed.data;
    try {
      const as = await requester(c);
      if (as === null) return noRequester(c);
      const created = await client().createRequest(as, {
        mediaType: r.mediaType,
        mediaId: r.tmdbId,
        ...(r.mediaType === "tv" ? { seasons: r.seasons ?? "all" } : {}),
      });
      s.catalogue.hide(r.mediaType === "tv" ? "Series" : "Movie", r.tmdbId);
      const mine = await toMine(as, created);
      if (!mine) return fail(c, "upstream-error", { upstream: "seerr", detail: "invalid" });
      s.logger.info("requests.created", { user: c.get("session").name, detail: r.mediaType });
      return c.json({ request: mine });
    } catch (err) {
      return upstream(c, err, "create");
    }
  });

  routes.get("/mine", async (c) => {
    try {
      // Listing creates nobody: a member who never asked for anything has nothing to list.
      const as = await requester(c, false);
      if (as === null) return c.json({ requests: [] });
      const list = (await client().requests(as, as)).slice(0, MAX_LISTED);
      // Titles one after another in a few lanes: fifty at once would be fifty Seerr (and TMDB) calls in parallel.
      const mine = (await mapLimit(list, TITLE_CONCURRENCY, (r) => toMine(as, r))).filter(
        (x): x is MyRequest => x !== null,
      );
      return c.json({ requests: mine });
    } catch (err) {
      return upstream(c, err, "mine");
    }
  });

  routes.delete("/:id", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) return fail(c, "not-found");
    try {
      const as = await requester(c, false);
      if (as === null) return fail(c, "forbidden", { detail: "not-own" });
      // Checked here first: Seerr lets a request manager delete anyone's, and the player only withdraws one's own
      // and only while it waits for approval.
      const r = await client().request(as, id);
      if (r.requestedBy?.id !== as) return fail(c, "forbidden", { detail: "not-own" });
      if (r.status !== 1) return fail(c, "request-refused", { detail: "not-pending" });
      await client().deleteRequest(as, id);
      if (r.media?.tmdbId) s.catalogue.unhide(r.media.mediaType === "tv" ? "Series" : "Movie", r.media.tmdbId);
      return c.json({ ok: true } satisfies Ok);
    } catch (err) {
      return upstream(c, err, "delete");
    }
  });

  routes.get("/image/:size/:file", async (c) => {
    const size = c.req.param("size");
    const file = c.req.param("file");
    if (!IMAGE_SIZES.has(size) || !IMAGE_FILE.test(file)) return fail(c, "not-found");
    try {
      const res = await client().image(size, file, c.req.raw.signal);
      return await sendImage(c, res);
    } catch (err) {
      return upstream(c, err, "image");
    }
  });

  return routes;
}
