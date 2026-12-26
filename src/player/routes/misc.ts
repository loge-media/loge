// The routes that work before sign-in: the shell's config, health, and browser error reports.
import { randomBytes } from "node:crypto";
import { type Context, Hono } from "hono";
import {
  type Addresses,
  API_VERSION,
  ClientLogSchema,
  type Health,
  MIN_CLIENT_API,
  type Ok,
  type PublicConfig,
  SPEED_MAX_BYTES,
} from "../contracts.ts";
import { fail, readJson } from "../http.ts";
import { scrubSecrets } from "../log.ts";
import { limitKey } from "../net.ts";
import { sessionOf } from "../security.ts";
import { serverId } from "../server-id.ts";
import type { AppEnv, Services } from "../services.ts";
import { tokenHash } from "../session.ts";

/** Report lines per minute: with a session, and per client address without one (the sign-in page can fail too). */
export const CLIENT_LOG_PER_SESSION = 30;
export const CLIENT_LOG_PER_IP = 10;
const HEALTH_CACHE_MS = 10_000;
const API = { apiVersion: API_VERSION, minClientApi: MIN_CLIENT_API };

export function configRoute(s: Services) {
  return (c: Context<AppEnv>) => {
    const settings = s.settings.current();
    const body: PublicConfig = settings
      ? {
          apiVersion: API_VERSION,
          configured: true,
          release: settings.release,
          features: settings.features,
          nav: settings.nav,
          language: settings.language,
          downloads: s.downloads.enabled,
          people: true,
          watched: true,
          history: true,
        }
      : {
          apiVersion: API_VERSION,
          configured: false,
          release: null,
          features: [],
          nav: [],
          language: { audio: ["original"], ui: "en", country: "US" },
        };
    return c.json(body);
  };
}

/** `/api/health` (what a monitor watches) and `/api/health/live` (the container health check: the process only). */
export function healthRoutes(s: Services): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  let cache: { at: number; value: Promise<Health> } | null = null;

  const compute = async (): Promise<Health> => {
    const settings = s.settings.current();
    if (!settings) {
      return { ok: false, configured: false, jellyfin: false, seerr: null, release: null, serverId: null, ...API };
    }
    const seerr = s.seerr();
    const [jellyfin, seerrOk] = await Promise.all([
      s.jellyfin.publicInfo().then(
        () => true,
        () => false,
      ),
      seerr && settings.features.includes("requests")
        ? seerr.status().then(
            () => true,
            () => false,
          )
        : Promise.resolve(null),
    ]);
    return {
      ok: jellyfin && seerrOk !== false,
      configured: true,
      jellyfin,
      seerr: seerrOk,
      release: settings.release,
      serverId: serverId(settings.session.secret),
      ...API,
    };
  };

  routes.get("/live", (c) => c.json({ ok: true } satisfies Ok));

  routes.get("/", async (c) => {
    const now = s.now();
    if (!cache || now - cache.at > HEALTH_CACHE_MS) cache = { at: now, value: compute() };
    const health = await cache.value;
    return c.json(health, health.ok ? 200 : 503);
  });

  return routes;
}

/** Browser errors into the container log, at `warn`. Scrubbed, capped, and limited per session or per address. */
export function clientLogRoutes(s: Services): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.post("/", async (c) => {
    const body = await readJson(c, ClientLogSchema);
    if (!body.ok) return body.res;
    const net = c.get("net");
    const usable = sessionOf(s, c);
    const budget = usable
      ? s.clientLog.take(`s:${tokenHash(usable.token)}`, body.data.entries.length, CLIENT_LOG_PER_SESSION)
      : s.clientLog.take(`ip:${limitKey(net.ip)}`, body.data.entries.length, CLIENT_LOG_PER_IP);
    if (budget.blocked) return fail(c, "rate-limited", { retryAfter: budget.retryAfterS });

    for (const entry of body.data.entries) {
      const where = entry.where ? scrubSecrets(entry.where.split(/[?#]/)[0] ?? "") : undefined;
      s.logger.warn("client.log", {
        ...(where ? { route: where } : {}),
        ...(usable ? { user: usable.name } : { ip: net.ip }),
        detail: `${entry.level}: ${scrubSecrets(entry.message)}`,
      });
    }
    return c.json({ ok: true } satisfies Ok);
  });

  return routes;
}

/** `/api/addresses`: where an app that is signed in finds this server, at home and on the way (docs/player.md §2.4.3). */
export function addressesRoute() {
  return (c: Context<AppEnv>) => {
    const settings = c.get("settings");
    return c.json({
      serverId: serverId(settings.session.secret),
      addresses: settings.addresses,
    } satisfies Addresses);
  };
}

let noise: Uint8Array<ArrayBuffer> | undefined;

/**
 * `/api/speed?bytes=…`: that many bytes for the app to time, so it knows what the line between it and this server
 * carries before it picks a version (docs/player.md §2.7e). Random, so that nothing on the way makes them smaller.
 */
export function speedRoute() {
  return (c: Context<AppEnv>) => {
    const asked = Number(c.req.query("bytes"));
    if (!Number.isInteger(asked) || asked < 1 || asked > SPEED_MAX_BYTES) {
      return fail(c, "bad-request", { detail: "bytes" });
    }
    noise ??= new Uint8Array(randomBytes(SPEED_MAX_BYTES));
    c.header("Content-Type", "application/octet-stream");
    c.header("Content-Length", String(asked));
    return c.body(noise.subarray(0, asked));
  };
}
