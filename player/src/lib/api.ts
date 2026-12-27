// The player's `/api` client: same-origin, relative, every answer parsed with the shared contract schemas. Errors are
// typed by code; the sentence for a code lives in the catalogue (i18n), never here. No DOM types: tests run this under
// Node with a stubbed fetch, and the browser-only reaction to a lost session is installed by the router.
import "./zod-csp.ts";
import type { z } from "zod";
import {
  ApiErrorSchema,
  CreatedRequestSchema,
  type CreateRequest,
  DevicesSchema,
  DownloadOptionsSchema,
  type DownloadRequest,
  DownloadSchema,
  DownloadsSchema,
  EpisodesSchema,
  type ErrorCode,
  HealthSchema,
  HistorySchema,
  HomeSchema,
  ItemDetailSchema,
  type LibraryKind,
  LibraryPageSchema,
  type LibrarySort,
  type LoginRequest,
  MeSchema,
  MyRequestsSchema,
  NextEpisodeSchema,
  OkSchema,
  OpenedSchema,
  PersonDetailSchema,
  PersonMoreSchema,
  PlayHealthSchema,
  type PlayRequest,
  PlayResponseSchema,
  ProfilesSchema,
  type ProgressRequest,
  PublicConfigSchema,
  RequestSearchSchema,
  SearchHistorySchema,
  SearchSchema,
  SimilarSchema,
  SuggestionsSchema,
  TitleSuggestionsSchema,
  TvSeasonsSchema,
} from "../../../src/player/contracts.ts";

/** `network`: no answer at all (offline, server down, timeout). `bad-response`: an answer that breaks the contract. */
export type ClientErrorCode = ErrorCode | "network" | "bad-response";

const TIMEOUT_MS = 15_000;
/** "Play" for a stream nobody has looked into yet, or whose film has just arrived. */
const PLAY_MS = 60_000;
/** The server looks into the file first, and one on the internet takes a while to answer. */
const LOOK_MS = 90_000;

export class ApiError extends Error {
  /** HTTP status, 0 when no answer arrived. */
  readonly status: number;
  readonly code: ClientErrorCode;
  /** Seconds, from the body or the `Retry-After` header. */
  readonly retryAfter: number | undefined;
  /** Which upstream failed, when the server said. */
  readonly upstream: "jellyfin" | "seerr" | undefined;
  /** What exactly, when the server said: a short code, never a sentence. */
  readonly detail: string | undefined;

  constructor(
    status: number,
    code: ClientErrorCode,
    extra: { retryAfter?: number | undefined; upstream?: "jellyfin" | "seerr" | undefined; detail?: string } = {},
  ) {
    super(extra.detail ? `${code}: ${extra.detail}` : code);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryAfter = extra.retryAfter;
    this.upstream = extra.upstream;
    this.detail = extra.detail;
  }
}

/** A 401 that means "your session is gone", as opposed to a wrong password at sign-in. */
export function isSessionExpired(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401 && err.code !== "invalid-credentials";
}

let onSessionLost: (() => void) | undefined;

/** The router installs this: a lost session anywhere leads to the sign-in page (which itself is left alone). */
export function setSessionLostHandler(fn: (() => void) | undefined): void {
  onSessionLost = fn;
}

export const sessionLost = (): void => onSessionLost?.();

export interface CallOptions {
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
  /** `low`: asked for ahead of time; whatever the page itself loads goes first */
  priority?: "low" | undefined;
  /**
   * Nobody has asked for it yet (a link that is pointed at, a list loaded ahead). When the session is over, that alone
   * takes nobody away from the page they are using: their next step does, and it knows where they wanted to go.
   */
  ahead?: boolean | undefined;
}

type Method = "GET" | "POST" | "DELETE";

/** Ends with the first of the two. `AbortSignal.any` is missing in browsers the build is made for (Safari before 17.4). */
function either(a: AbortSignal, b: AbortSignal): AbortSignal {
  const both = new AbortController();
  for (const s of [a, b]) {
    if (s.aborted) both.abort(s.reason);
    // the first one takes both listeners away
    else s.addEventListener("abort", () => both.abort(s.reason), { once: true, signal: both.signal });
  }
  return both.signal;
}

async function send(method: Method, path: string, body: unknown, options?: CallOptions): Promise<Response> {
  const signal = options?.signal;
  const headers: Record<string, string> = { Accept: "application/json" };
  let payload: string | undefined;
  if (method !== "GET") {
    // Writes must be JSON (the server's CSRF rule), so even an empty body is `{}`.
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body ?? {});
  }
  const timeout = AbortSignal.timeout(options?.timeoutMs ?? TIMEOUT_MS);
  const init: RequestInit = {
    method,
    headers,
    body: payload,
    credentials: "same-origin",
    cache: "no-store",
    ...(options?.priority ? { priority: options.priority } : {}),
    signal: signal ? either(signal, timeout) : timeout,
  };
  // Nothing but the request itself in here: a mistake in the code above is no missing connection, and must not look it.
  try {
    return await fetch(path, init);
  } catch (err) {
    // A caller's own abort (React Query cancelling) passes through untouched.
    if (signal?.aborted) throw err;
    throw new ApiError(0, "network");
  }
}

async function readJson(res: Response): Promise<unknown> {
  if (res.status === 204) return null;
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

/** A failed answer as an `ApiError`: the contract's body when there is one, else a code from the status. */
export function toApiError(res: Response, json: unknown): ApiError {
  const header = Number(res.headers.get("Retry-After"));
  const headerRetry = Number.isFinite(header) && header > 0 ? header : undefined;
  const parsed = ApiErrorSchema.safeParse(json);
  if (parsed.success) {
    const { error, retryAfter, upstream, detail } = parsed.data;
    return new ApiError(res.status, error, {
      retryAfter: retryAfter ?? headerRetry,
      upstream,
      ...(detail ? { detail } : {}),
    });
  }
  // No contract body: something in between (a proxy, the dev server) answered.
  return new ApiError(res.status, codeForStatus(res.status), { retryAfter: headerRetry });
}

export function codeForStatus(status: number): ErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not-found";
  if (status === 413) return "payload-too-large";
  if (status === 415) return "unsupported-media-type";
  if (status === 429) return "rate-limited";
  if (status === 500) return "internal";
  if (status === 502) return "upstream-error";
  if (status === 504) return "upstream-timeout";
  if (status >= 500) return "unavailable";
  return "bad-request";
}

/** One call: send, check, parse with `schema`. A 401 that ends a session also tells the router. */
export async function request<S extends z.ZodType>(
  method: Method,
  path: string,
  schema: S,
  body?: unknown,
  options?: CallOptions,
): Promise<z.output<S>> {
  const res = await send(method, path, body, options);
  const json = await readJson(res);
  if (!res.ok) {
    const err = toApiError(res, json);
    if (isSessionExpired(err) && !options?.ahead) onSessionLost?.();
    throw err;
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new ApiError(res.status, "bad-response");
  return parsed.data;
}

const enc = encodeURIComponent;

/** `GET /api/health` answers 503 with the same body when an upstream is down; both are a valid reading. */
async function health(options?: CallOptions) {
  const res = await send("GET", "/api/health", undefined, options);
  const json = await readJson(res);
  if (res.ok || res.status === 503) {
    const parsed = HealthSchema.safeParse(json);
    if (parsed.success) return parsed.data;
  }
  if (!res.ok) throw toApiError(res, json);
  throw new ApiError(res.status, "bad-response");
}

export const api = {
  config: (o?: CallOptions) => request("GET", "/api/config", PublicConfigSchema, undefined, o),
  health,
  /** Loge's server itself, whatever is behind it */
  live: (o?: CallOptions) => request("GET", "/api/health/live", OkSchema, undefined, o),
  me: (o?: CallOptions) => request("GET", "/api/auth/me", MeSchema, undefined, o),
  profiles: (o?: CallOptions) => request("GET", "/api/profiles", ProfilesSchema, undefined, o),
  login: (body: LoginRequest) => request("POST", "/api/auth/login", MeSchema, body),
  handoff: (code: string) => request("POST", "/api/auth/handoff", MeSchema, { code }),
  logout: () => request("POST", "/api/auth/logout", OkSchema, {}),
  devices: (o?: CallOptions) => request("GET", "/api/auth/devices", DevicesSchema, undefined, o),
  signOutDevice: (id: string) => request("DELETE", `/api/auth/devices/${enc(id)}`, OkSchema, {}),

  home: (o?: CallOptions) => request("GET", "/api/home", HomeSchema, undefined, o),
  history: (user: string | null, before: string | null, o?: CallOptions) => {
    const q = new URLSearchParams({ ...(user ? { user } : {}), ...(before ? { before } : {}) });
    return request("GET", `/api/history?${q}`, HistorySchema, undefined, o);
  },
  clearHistory: () => request("DELETE", "/api/history", OkSchema, {}),
  suggestions: (o?: CallOptions) => request("GET", "/api/suggestions", SuggestionsSchema, undefined, o),
  openTitle: (kind: string, tmdb: string, o?: CallOptions) =>
    request("GET", `/api/suggestions/open/${enc(kind)}/${enc(tmdb)}`, OpenedSchema, undefined, o),
  similar: (id: string, o?: CallOptions) =>
    request("GET", `/api/suggestions/similar/${enc(id)}`, SimilarSchema, undefined, o),
  person: (id: string, o?: CallOptions) => request("GET", `/api/people/${enc(id)}`, PersonDetailSchema, undefined, o),
  personMore: (id: string, o?: CallOptions) =>
    request("GET", `/api/people/${enc(id)}/more`, PersonMoreSchema, undefined, o),
  library: (kind: LibraryKind, sort: LibrarySort, start: number, o?: CallOptions) =>
    request("GET", `/api/library/${kind}?sort=${sort}&start=${start}`, LibraryPageSchema, undefined, o),
  item: (id: string, o?: CallOptions) => request("GET", `/api/items/${enc(id)}`, ItemDetailSchema, undefined, o),
  episodes: (seriesId: string, seasonId: string, o?: CallOptions) =>
    request("GET", `/api/series/${enc(seriesId)}/episodes?season=${enc(seasonId)}`, EpisodesSchema, undefined, o),
  nextEpisode: (seriesId: string, episodeId: string, o?: CallOptions) =>
    request("GET", `/api/series/${enc(seriesId)}/next?episode=${enc(episodeId)}`, NextEpisodeSchema, undefined, o),
  search: (q: string, o?: CallOptions) => request("GET", `/api/search?q=${enc(q)}`, SearchSchema, undefined, o),
  suggestTitles: (q: string, from: "library" | "catalog", o?: CallOptions) =>
    request("GET", `/api/search/suggest?q=${enc(q)}&from=${from}`, TitleSuggestionsSchema, undefined, o),
  searches: (o?: CallOptions) => request("GET", "/api/search/history", SearchHistorySchema, undefined, o),
  rememberSearch: (q: string) => request("POST", "/api/search/history", SearchHistorySchema, { q }),
  forgetSearch: (id: string) => request("DELETE", `/api/search/history/${enc(id)}`, SearchHistorySchema, {}),
  forgetSearches: () => request("DELETE", "/api/search/history", SearchHistorySchema, {}),
  favorite: (id: string, on: boolean) => request("POST", `/api/items/${enc(id)}/favorite`, OkSchema, { on }),
  /** A long series takes Jellyfin a while. */
  played: (id: string, on: boolean) =>
    request("POST", `/api/items/${enc(id)}/played`, OkSchema, { on }, { timeoutMs: 45_000 }),

  play: (id: string, body: PlayRequest) =>
    request("POST", `/api/items/${enc(id)}/play`, PlayResponseSchema, body, {
      timeoutMs: PLAY_MS,
    }),
  warm: (id: string, mediaSourceId: string) =>
    request("POST", `/api/items/${enc(id)}/warm`, OkSchema, { mediaSourceId, wait: true }),
  playHealth: (id: string, playSessionId: string, fps: number | null) =>
    request(
      "GET",
      `/api/items/${enc(id)}/play-health?ps=${enc(playSessionId)}${fps ? `&fps=${fps}` : ""}`,
      PlayHealthSchema,
    ),
  progress: (id: string, body: ProgressRequest) =>
    request("POST", `/api/items/${enc(id)}/progress`, OkSchema, body).then(() => undefined),
  /** The last report when the page goes away: `keepalive` lets it outlive the page; settles when it is answered. */
  progressOnLeave: (id: string, body: ProgressRequest): Promise<void> =>
    fetch(`/api/items/${enc(id)}/progress`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      credentials: "same-origin",
      keepalive: true,
    }).then(
      () => undefined,
      () => undefined,
    ),

  downloadOptions: (id: string, mediaSourceId?: string, audio?: string | null, o?: CallOptions) => {
    const q = new URLSearchParams({ ...(mediaSourceId ? { mediaSourceId } : {}), ...(audio ? { audio } : {}) });
    return request("GET", `/api/items/${enc(id)}/downloads?${q}`, DownloadOptionsSchema, undefined, {
      ...o,
      timeoutMs: LOOK_MS,
    });
  },
  startDownload: (body: DownloadRequest) =>
    request("POST", "/api/downloads", DownloadSchema, body, { timeoutMs: LOOK_MS }),
  downloads: (o?: CallOptions) => request("GET", "/api/downloads", DownloadsSchema, undefined, o),
  removeDownload: (id: string) => request("DELETE", `/api/downloads/${enc(id)}`, OkSchema, {}),

  requestSearch: (q: string, o?: CallOptions) =>
    request("GET", `/api/requests/search?q=${enc(q)}`, RequestSearchSchema, undefined, o),
  tvSeasons: (tmdbId: number, o?: CallOptions) =>
    request("GET", `/api/requests/tv/${tmdbId}`, TvSeasonsSchema, undefined, o),
  createRequest: (body: CreateRequest) => request("POST", "/api/requests", CreatedRequestSchema, body),
  myRequests: (o?: CallOptions) => request("GET", "/api/requests/mine", MyRequestsSchema, undefined, o),
  cancelRequest: (id: number) => request("DELETE", `/api/requests/${id}`, OkSchema, {}),
};
