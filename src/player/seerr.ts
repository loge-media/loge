// Requests through Seerr (docs/player.md §2.7, §0.3 D11). The player holds Seerr's API key and acts as one Seerr user
// at a time with `X-API-User`, so Seerr applies that user's own permissions and quota. That header is always the
// Seerr user linked to the signed-in Jellyfin user, looked up here; it never comes from the browser, and it is never
// sent empty, because Seerr treats an empty one as the owner.
//
// Seerr's API as used here (from the Overseerr/Jellyseerr code that Seerr 3.x continues; to check against 3.5.0 on
// a real install, docs/player.md §0.2 question 4):
// - `GET /api/v1/user?take&skip` → `{ pageInfo: { pages }, results: [{ id, jellyfinUserId, permissions }] }`
// - `GET /api/v1/user/:id` → `{ id, jellyfinUserId, permissions }`
// - `POST /api/v1/user/import-from-jellyfin` `{ jellyfinUserIds }` → the created users (existing ones are skipped)
// - `POST /api/v1/user/:id/settings/permissions` `{ permissions }`
// - `GET /api/v1/search?query&page`, `GET /api/v1/movie/:id`, `GET /api/v1/tv/:id`
// - `POST /api/v1/request`, `GET /api/v1/request?requestedBy`, `GET|DELETE /api/v1/request/:id`
// - `GET /api/v1/discover/trending?page&language&mediaType&timeWindow`, `GET /api/v1/movie|tv/:id/recommendations?page&language`: TMDB's lists,
//   without titles for adults, with Seerr's own state of each
// - `GET /api/v1/person/:id/combined_credits?language` → `{ cast: [{ character, … }], crew: [{ job, … }] }`, the same way
// - images: `/imageproxy/tmdb/t/p/<size>/<file>`
import { z } from "zod";
import type { Title } from "./catalogue.ts";
import type { CatalogTitle, MyRequest, RequestState } from "./contracts.ts";
import { type Fetch, type Query, queryString, trimBase, UpstreamError, upstreamFetch } from "./http.ts";
import { plainId } from "./jellyfin.ts";

/**
 * Seerr's permission bits (Overseerr's `Permission` enum, kept by Jellyseerr and Seerr): REQUEST = 32,
 * AUTO_APPROVE = 128, AUTO_APPROVE_MOVIE = 256, AUTO_APPROVE_TV = 512. Not checked against Seerr 3.5.0 itself.
 */
export const PERMISSION = { REQUEST: 32, AUTO_APPROVE: 128, AUTO_APPROVE_MOVIE: 256, AUTO_APPROVE_TV: 512 } as const;
export const AUTO_APPROVE_BITS = PERMISSION.AUTO_APPROVE | PERMISSION.AUTO_APPROVE_MOVIE | PERMISSION.AUTO_APPROVE_TV;

const SeerrUserSchema = z.object({
  id: z.number().int(),
  jellyfinUserId: z.string().nullish(),
  permissions: z.number().int().nullish(),
});
export type SeerrUser = z.infer<typeof SeerrUserSchema>;

const UserPageSchema = z.object({
  pageInfo: z.object({ pages: z.number().int().nullish(), results: z.number().int().nullish() }).nullish(),
  results: z.array(SeerrUserSchema),
});

const MediaInfoSchema = z
  .object({
    status: z.number().int().nullish(),
    jellyfinMediaId: z.string().nullish(),
    seasons: z.array(z.object({ seasonNumber: z.number().int(), status: z.number().int().nullish() })).nullish(),
  })
  .nullish();

const SearchItemSchema = z.object({
  id: z.number().int(),
  mediaType: z.string(),
  title: z.string().nullish(),
  name: z.string().nullish(),
  releaseDate: z.string().nullish(),
  firstAirDate: z.string().nullish(),
  overview: z.string().nullish(),
  posterPath: z.string().nullish(),
  adult: z.boolean().nullish(),
  voteAverage: z.number().nullish(),
  mediaInfo: MediaInfoSchema,
});
type SearchItem = z.infer<typeof SearchItemSchema>;

/** A title among someone's credits, with what they did for it. */
const CreditSchema = SearchItemSchema.extend({
  genreIds: z.array(z.number()).nullish(),
  voteCount: z.number().nullish(),
  character: z.string().nullish(),
  job: z.string().nullish(),
});
export type SeerrCredit = z.infer<typeof CreditSchema>;
const CreditsSchema = z.object({ cast: z.array(z.unknown()), crew: z.array(z.unknown()) });

const SearchPageSchema = z.object({ results: z.array(z.unknown()) });

const TvSchema = SearchItemSchema.extend({
  seasons: z.array(z.object({ seasonNumber: z.number().int(), episodeCount: z.number().int().nullish() })).nullish(),
});
export type SeerrTv = z.infer<typeof TvSchema>;

const RequestSchema = z.object({
  id: z.number().int(),
  status: z.number().int(),
  createdAt: z.string().nullish(),
  type: z.string().nullish(),
  media: z
    .object({
      tmdbId: z.number().int().nullish(),
      mediaType: z.string().nullish(),
      status: z.number().int().nullish(),
      jellyfinMediaId: z.string().nullish(),
      /** what Radarr or Sonarr is downloading for it; Seerr asks them every minute */
      downloadStatus: z.array(z.unknown()).nullish(),
    })
    .nullish(),
  seasons: z.array(z.object({ seasonNumber: z.number().int() })).nullish(),
  requestedBy: z.object({ id: z.number().int() }).nullish(),
});
export type SeerrRequest = z.infer<typeof RequestSchema>;

const RequestPageSchema = z.object({ results: z.array(RequestSchema) });

// ---------------------------------------------------------------- mapping

/** Seerr's media status: 1 unknown, 2 pending, 3 processing, 4 partially available, 5 available (6+: newer states). */
export function availability(status: number | null | undefined): CatalogTitle["availability"] {
  switch (status) {
    case 2:
      return "pending";
    case 3:
      return "processing";
    case 4:
      return "partial";
    case 5:
      return "available";
    default:
      return "unknown";
  }
}

/**
 * Seerr's request status: 1 pending, 2 approved, 3 declined, 4 failed, 5 completed; the media status refines 2. Seerr
 * calls everything it handed on "processing". Without a download that is "waiting": no release was found yet, which can
 * take long, or the film just arrived and Seerr has not seen it in Jellyfin yet (it looks every five minutes).
 */
export function requestState(
  status: number,
  mediaStatus: number | null | undefined,
  downloads?: unknown[] | null,
): RequestState {
  if (status === 1) return "pending";
  if (status === 3) return "declined";
  if (status === 4) return "failed";
  if (status === 5 || mediaStatus === 5) return "available";
  if (mediaStatus === 3 || mediaStatus === 4) return downloads?.length === 0 ? "waiting" : "processing";
  return "approved";
}

export const IMAGE_SIZES = new Set(["w92", "w154", "w185", "w342", "w500", "w780", "original"]);
export const IMAGE_FILE = /^[A-Za-z0-9]{10,40}\.(jpg|png)$/;

/** `/abc.jpg` → `/api/requests/image/w342/abc.jpg`, null when Seerr's path is not a plain TMDB file name. */
export function posterUrl(path: string | null | undefined, size = "w342"): string | null {
  const file = (path ?? "").replace(/^\//, "");
  return IMAGE_FILE.test(file) ? `/api/requests/image/${size}/${file}` : null;
}

const yearOf = (date: string | null | undefined): number | null => {
  const y = Number((date ?? "").slice(0, 4));
  return Number.isInteger(y) && y > 1800 ? y : null;
};

const HEX = /^[0-9a-f]{32}$/;

export function toCatalogTitle(item: SearchItem): CatalogTitle | null {
  if (item.mediaType !== "movie" && item.mediaType !== "tv") return null;
  const libraryId = item.mediaInfo?.jellyfinMediaId ? plainId(item.mediaInfo.jellyfinMediaId) : null;
  return {
    mediaType: item.mediaType,
    tmdbId: item.id,
    title: item.title ?? item.name ?? "",
    year: yearOf(item.releaseDate ?? item.firstAirDate),
    overview: item.overview ?? null,
    poster: posterUrl(item.posterPath),
    availability: availability(item.mediaInfo?.status),
    libraryId: libraryId && HEX.test(libraryId) ? libraryId : null,
  };
}

/** Whether a title that had its premiere then (ms) can be had at home. */
export type IsOut = (kind: Title["kind"], premiere: number) => boolean;

function newTitles(kind: Title["kind"], raw: unknown, out: IsOut): Title[] {
  return SearchPageSchema.parse(raw).results.flatMap((r) => {
    const item = SearchItemSchema.omit({ mediaType: true }).safeParse(r);
    if (!item.success || item.data.adult === true || (item.data.mediaInfo?.status ?? 1) > 1) return [];
    const { id, title, name, posterPath, voteAverage } = item.data;
    const poster = (posterPath ?? "").replace(/^\//, "");
    const premiere = (kind === "Movie" ? item.data.releaseDate : item.data.firstAirDate) ?? "";
    const year = yearOf(premiere);
    if (!out(kind, Date.parse(premiere))) return [];
    if (!IMAGE_FILE.test(poster) || year === null || !(title ?? name)) return [];
    return [
      { kind, tmdb: id, name: title ?? name ?? "", year, poster, genres: [], people: [], rating: voteAverage || null },
    ];
  });
}

export function toMyRequest(r: SeerrRequest, title: CatalogTitle): MyRequest {
  return {
    id: r.id,
    state: requestState(r.status, r.media?.status, r.media?.downloadStatus),
    title,
    seasons: r.seasons && r.seasons.length > 0 ? r.seasons.map((s) => s.seasonNumber) : null,
    createdAt: r.createdAt ?? "",
    canCancel: r.status === 1,
  };
}

// ---------------------------------------------------------------- client

/**
 * Seerr checks the query as sent and answers 400 to every reserved character in it, also to the `+` URLSearchParams
 * writes for a space and to the signs encodeURIComponent leaves alone.
 */
const seerrQuery = (query: Query): string =>
  queryString(query)
    .replaceAll("+", "%20")
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface SeerrOptions {
  url: string;
  apiKey: string;
  fetch: Fetch;
  timeoutMs?: number;
}

export class SeerrClient {
  readonly #base: string;
  readonly #key: string;
  readonly #fetch: Fetch;
  readonly #timeoutMs: number;

  constructor(o: SeerrOptions) {
    this.#base = trimBase(o.url);
    this.#key = o.apiKey;
    this.#fetch = o.fetch;
    this.#timeoutMs = o.timeoutMs ?? 10_000;
  }

  /**
   * One call. `as` is the Seerr user to act as, or "key" for the API key's own user (only for the user lookup and
   * import, which need the admin's rights). There is no way to pass an empty `X-API-User`.
   */
  async #call(
    method: "GET" | "POST" | "DELETE",
    path: string,
    as: number | "key",
    options: { query?: Query; body?: unknown; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const headers: Record<string, string> = { "X-Api-Key": this.#key, Accept: "application/json" };
    if (as !== "key") {
      if (!Number.isInteger(as) || as <= 0) throw new UpstreamError("seerr", "invalid");
      headers["X-API-User"] = String(as);
    }
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await upstreamFetch(this.#fetch, "seerr", `${this.#base}${path}${seerrQuery(options.query ?? {})}`, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: this.#timeoutMs,
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new UpstreamError("seerr", "status", res.status);
    }
    if (res.status === 204) return null;
    const text = await res.text();
    if (text === "") return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new UpstreamError("seerr", "invalid");
    }
  }

  async status(timeoutMs = 3_000): Promise<void> {
    const res = await upstreamFetch(this.#fetch, "seerr", `${this.#base}/api/v1/status`, { timeoutMs });
    await res.body?.cancel();
    if (!res.ok) throw new UpstreamError("seerr", "status", res.status);
  }

  /** Every Seerr user, page by page (a household has few; capped so a broken answer can't loop). */
  async users(): Promise<SeerrUser[]> {
    const out: SeerrUser[] = [];
    const take = 100;
    for (let page = 0; page < 20; page++) {
      const parsed = UserPageSchema.parse(
        await this.#call("GET", "/api/v1/user", "key", { query: { take, skip: page * take } }),
      );
      out.push(...parsed.results);
      const pages = parsed.pageInfo?.pages ?? 1;
      if (parsed.results.length < take || page + 1 >= pages) break;
    }
    return out;
  }

  async importFromJellyfin(jellyfinUserId: string): Promise<SeerrUser[]> {
    const raw = await this.#call("POST", "/api/v1/user/import-from-jellyfin", "key", {
      body: { jellyfinUserIds: [jellyfinUserId] },
    });
    return z.array(SeerrUserSchema).catch([]).parse(raw);
  }

  /** One user with its current permissions (the key's own rights). */
  async user(userId: number): Promise<SeerrUser> {
    if (!Number.isInteger(userId) || userId <= 0) throw new UpstreamError("seerr", "invalid");
    return SeerrUserSchema.parse(await this.#call("GET", `/api/v1/user/${userId}`, "key"));
  }

  async setPermissions(userId: number, permissions: number): Promise<void> {
    await this.#call("POST", `/api/v1/user/${userId}/settings/permissions`, "key", { body: { permissions } });
  }

  async search(as: number, query: string): Promise<CatalogTitle[]> {
    const raw = SearchPageSchema.parse(await this.#call("GET", "/api/v1/search", as, { query: { query, page: 1 } }));
    const out: CatalogTitle[] = [];
    for (const r of raw.results) {
      const item = SearchItemSchema.safeParse(r);
      if (!item.success) continue;
      const t = toCatalogTitle(item.data);
      if (t) out.push(t);
    }
    return out;
  }

  /** Films and series by name for the suggestions (the key's own rights), without what is there or asked for already. */
  async find(query: string, language: string, signal: AbortSignal): Promise<Title[]> {
    const raw = await this.#call("GET", "/api/v1/search", "key", { query: { query, page: 1, language }, signal });
    return SearchPageSchema.parse(raw).results.flatMap((r) => {
      const type = (r as { mediaType?: unknown } | null)?.mediaType;
      if (type !== "movie" && type !== "tv") return [];
      // What is not out yet can be asked for all the same.
      return newTitles(type === "tv" ? "Series" : "Movie", { results: [r] }, () => true);
    });
  }

  async title(as: number, mediaType: "movie" | "tv", tmdbId: number): Promise<CatalogTitle | null> {
    const raw = await this.#call("GET", `/api/v1/${mediaType}/${tmdbId}`, as);
    const item = SearchItemSchema.safeParse({ ...(raw as object), mediaType });
    return item.success ? toCatalogTitle(item.data) : null;
  }

  async tv(as: number, tmdbId: number): Promise<SeerrTv> {
    return TvSchema.parse({ ...((await this.#call("GET", `/api/v1/tv/${tmdbId}`, as)) as object), mediaType: "tv" });
  }

  /**
   * What is popular this week, for everyone alike (the key's own rights), without what the library has or someone asked
   * for, and only what is `out`. Not from `/discover/movies`: its `language` picks films made in that language.
   */
  async popular(kind: Title["kind"], page: number, language: string, out: IsOut): Promise<Title[]> {
    const query = { page, language, mediaType: kind === "Movie" ? "movie" : "tv", timeWindow: "week" };
    return newTitles(kind, await this.#call("GET", "/api/v1/discover/trending", "key", { query }), out);
  }

  /** What TMDB recommends to those who liked this title, with the same left out. */
  async recommendations(kind: Title["kind"], tmdbId: number, language: string, out: IsOut): Promise<Title[]> {
    const path = `/api/v1/${kind === "Movie" ? "movie" : "tv"}/${tmdbId}/recommendations`;
    return newTitles(kind, await this.#call("GET", path, "key", { query: { page: 1, language } }), out);
  }

  /** What someone played in and what they did behind the camera, as TMDB has it (the key's own rights). */
  async credits(personId: number, language: string): Promise<SeerrCredit[]> {
    const path = `/api/v1/person/${personId}/combined_credits`;
    const { cast, crew } = CreditsSchema.parse(await this.#call("GET", path, "key", { query: { language } }));
    return [...cast, ...crew].flatMap((r) => {
      const credit = CreditSchema.safeParse(r);
      return credit.success && credit.data.adult !== true ? [credit.data] : [];
    });
  }

  async createRequest(
    as: number,
    body: { mediaType: "movie" | "tv"; mediaId: number; seasons?: number[] | "all" },
  ): Promise<SeerrRequest> {
    return RequestSchema.parse(await this.#call("POST", "/api/v1/request", as, { body }));
  }

  async requests(as: number, requestedBy: number): Promise<SeerrRequest[]> {
    const raw = await this.#call("GET", "/api/v1/request", as, {
      query: { take: 100, skip: 0, filter: "all", sort: "added", requestedBy },
    });
    // Filtered again here: older Seerr versions ignore `requestedBy`, and a user who may see everyone's requests
    // would otherwise get them all.
    return RequestPageSchema.parse(raw).results.filter((r) => r.requestedBy?.id === requestedBy);
  }

  async request(as: number, id: number): Promise<SeerrRequest> {
    return RequestSchema.parse(await this.#call("GET", `/api/v1/request/${id}`, as));
  }

  async deleteRequest(as: number, id: number): Promise<void> {
    await this.#call("DELETE", `/api/v1/request/${id}`, as);
  }

  /** A poster through Seerr's image proxy, else straight from TMDB (from the server, so the CSP stays at 'self'). */
  async image(size: string, file: string, signal: AbortSignal): Promise<Response> {
    if (!IMAGE_SIZES.has(size) || !IMAGE_FILE.test(file)) throw new UpstreamError("seerr", "invalid");
    const proxied = await upstreamFetch(this.#fetch, "seerr", `${this.#base}/imageproxy/tmdb/t/p/${size}/${file}`, {
      headers: { "X-Api-Key": this.#key },
      timeoutMs: this.#timeoutMs,
      signal,
    }).catch(() => null);
    if (proxied?.ok && /^image\//i.test(proxied.headers.get("content-type") ?? "")) return proxied;
    await proxied?.body?.cancel();
    const direct = await upstreamFetch(this.#fetch, "seerr", `https://image.tmdb.org/t/p/${size}/${file}`, {
      timeoutMs: this.#timeoutMs,
      signal,
    });
    if (!direct.ok) {
      await direct.body?.cancel();
      throw new UpstreamError("seerr", "status", direct.status);
    }
    return direct;
  }
}
