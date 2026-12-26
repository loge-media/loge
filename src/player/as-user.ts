// Jellyfin with the signed-in user's own token, as the browse routes and the suggestions ask it.
import type { Context } from "hono";
import { z } from "zod";
import type { Feature } from "./contracts.ts";
import { addressFor } from "./household.ts";
import { fail, type Query, UpstreamError, upstreamFail } from "./http.ts";
import { plainId } from "./jellyfin.ts";
import { type Dto, DtoSchema, parseItems } from "./jellyfin-map.ts";
import { endSession } from "./security.ts";
import type { AppEnv, Services } from "./services.ts";
import { authOf, type Session } from "./session.ts";

const IMAGES = "Primary,Backdrop,Logo,Thumb";
export const CARD_FIELDS = "Genres,ProviderIds,RecursiveItemCount";

export const has = (c: Context<AppEnv>, f: Feature): boolean => c.get("settings").features.includes(f);

/** Only the kinds whose feature is on (`films`, `series`), for lists that would mix them. */
export const kinds = (c: Context<AppEnv>, wanted: ("Movie" | "Series" | "Episode")[]): string =>
  wanted.filter((k) => (k === "Movie" ? has(c, "films") : has(c, "series"))).join(",");

export type AsUser = ReturnType<typeof asUser>;

/** Somebody Jellyfin is asked for, and from where: `unknown` when it is not their request that asks. */
export interface Who {
  session: Session;
  ip: string;
}

export function whoOf(c: Context<AppEnv>): Who {
  const session = c.get("session");
  return { session, ip: addressFor(c, session.userId) };
}

export const asUser = (s: Services, c: Context<AppEnv>) => as(s, whoOf(c));

export function as(s: Services, { session, ip }: Who) {
  const auth = authOf(session, ip);
  const get = (path: string, query: Query = {}, timeoutMs?: number, signal?: AbortSignal) =>
    s.jellyfin.call("GET", path, auth, {
      query: { userId: session.userId, ...query },
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(signal ? { signal } : {}),
    });
  return {
    userId: session.userId,
    get,
    post: (path: string, body?: unknown, query: Query = {}) =>
      s.jellyfin.call("POST", path, auth, { query: { userId: session.userId, ...query }, body, timeoutMs: 30_000 }),
    del: (path: string, query: Query = {}, timeoutMs?: number) =>
      s.jellyfin.call("DELETE", path, auth, { query, ...(timeoutMs !== undefined ? { timeoutMs } : {}) }),
    list: async (path: string, query: Query, timeoutMs?: number, signal?: AbortSignal): Promise<Dto[]> =>
      parseItems(await get(path, { EnableImageTypes: IMAGES, ImageTypeLimit: 1, ...query }, timeoutMs, signal)),
  };
}

/**
 * An episode with the original language of its series: Jellyfin names it for films and series only. Without an answer the
 * episode stays as it is, and its file decides (`originalLanguage`).
 */
export async function withSeriesLanguage(api: AsUser, item: Dto): Promise<Dto> {
  if (item.Type !== "Episode" || item.OriginalLanguage || !item.SeriesId) return item;
  try {
    const series = DtoSchema.parse(await api.get(`/Items/${plainId(item.SeriesId)}`, {}, 3_000));
    return { ...item, OriginalLanguage: series.OriginalLanguage };
  } catch {
    return item;
  }
}

/**
 * 401 from Jellyfin ends the session; 403 is its answer to a good token (`JellyfinClient.me`) and stays one; 404 is ours
 * too; the rest maps to the upstream codes.
 */
export function jellyfinFail(s: Services, c: Context<AppEnv>, err: unknown, what: string): Response {
  if (err instanceof z.ZodError) {
    s.logger.warn("jellyfin.invalid", { upstream: "jellyfin", detail: what });
    return fail(c, "upstream-error", { upstream: "jellyfin", detail: "invalid" });
  }
  if (!(err instanceof UpstreamError)) throw err;
  if (err.status === 401) return endSession(s, c);
  s.logger.warn("jellyfin.failed", { upstream: "jellyfin", reason: err.kind, detail: `${what} ${err.status ?? ""}` });
  if (err.status === 403) return fail(c, "forbidden", { detail: "not-now" });
  if (err.status === 404 || err.status === 400) return fail(c, "not-found");
  return upstreamFail(c, err);
}
