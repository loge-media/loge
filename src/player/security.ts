// The player's own guards (docs/player.md §0.3 D6, D7): who is asking and over what, the host names it answers for,
// CSRF for writes, the session, and the headers on every answer.
import type { Context, MiddlewareHandler } from "hono";
import { addressFor } from "./household.ts";
import { fail } from "./http.ts";
import { type Net, netOf, TrustedSet } from "./net.ts";
import type { AppEnv, Services } from "./services.ts";
import {
  authOf,
  CHECK_EVERY_MS,
  clearSession,
  hasSessionCookie,
  RESEAL_AFTER_MS,
  readSession,
  type Session,
  writeSession,
} from "./session.ts";

export const CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "connect-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

const NOBODY = new TrustedSet();

/** Works out the client address and scheme once per request (net.ts), for limits, cookies and the CSRF check. */
export function netMiddleware(s: Services): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const settings = s.settings.current();
    const trusted = s.proxies.empty ? NOBODY : await s.proxies.addresses();
    c.set("net", netOf(c, trusted, settings?.cookies.secure ?? "auto"));
    c.set("ownNetworks", s.ownNetworks);
    await next();
  };
}

/**
 * The host names it answers for: Loge Desktop's own address (from its environment, so it also holds before there are
 * settings, and after its port moved), else the settings' `allowedHosts`. Any other `Host` is answered 421, before
 * anything else runs.
 */
export function hostGuard(s: Services): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const allowed = s.hosts ?? s.settings.current()?.allowedHosts ?? [];
    if (allowed.length > 0) {
      const list = allowed.map((h) => h.toLowerCase());
      const host = c.get("net").host;
      let urlHost = host;
      try {
        urlHost = new URL(c.req.url).host.toLowerCase();
      } catch {}
      // An absolute request line names its own host; both have to be one of ours.
      if (!list.includes(host) || !list.includes(urlHost)) return c.body("misdirected request", 421);
    }
    await next();
  };
}

/**
 * Headers on every answer. `/jf/` answers get their own (MEDIA_HEADERS, set by the pass-through) and only keep
 * `nosniff` from here; HSTS goes only on answers that went out as HTTPS.
 */
export function securityHeaders(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    const h = c.res.headers;
    h.set("X-Content-Type-Options", "nosniff");
    if (c.get("net")?.https) h.set("Strict-Transport-Security", "max-age=31536000");
    if (isMediaPath(c.req.path)) return;
    h.set("Referrer-Policy", "same-origin");
    h.set("X-Frame-Options", "DENY");
    const type = h.get("Content-Type") ?? "";
    if (c.req.path.startsWith("/api/")) {
      // A poster from the request search or the suggestions may be cached by the browser; everything else under /api is per user.
      if (!h.has("Cache-Control") || !/^\/api\/(requests|suggestions)\/image\//.test(c.req.path))
        h.set("Cache-Control", "no-store");
      if (!h.has("Content-Security-Policy")) h.set("Content-Security-Policy", CSP);
    } else if (type.startsWith("text/html")) {
      h.set("Content-Security-Policy", CSP);
    }
  };
}

export const isMediaPath = (path: string): boolean => path === "/jf" || path.toLowerCase().startsWith("/jf/");

const JSON_TYPE = /^application\/json\s*(;|$)/i;

/**
 * CSRF for every write below `/api`: `Sec-Fetch-Site: same-origin`, or without that header an `Origin` equal to this
 * request's own origin (`null` and a missing `Origin` are refused); plus `Content-Type: application/json`, which no
 * cross-site form or beacon can send without a preflight. Browsers send no `Sec-Fetch-*` to plain-HTTP LAN addresses,
 * so the `Origin` rule is the usual one there.
 */
export function csrf(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const method = c.req.method;
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
    if (!sameOrigin(c, c.get("net"))) return fail(c, "forbidden", { detail: "origin" });
    if (!JSON_TYPE.test(c.req.header("content-type") ?? "")) return fail(c, "unsupported-media-type");
    await next();
  };
}

export function sameOrigin(c: Context, net: Net): boolean {
  const site = c.req.header("sec-fetch-site");
  if (site !== undefined) return site.trim().toLowerCase() === "same-origin";
  const origin = c.req.header("origin");
  if (!origin || origin === "null") return false;
  return origin.toLowerCase() === net.origin;
}

/** Everything but `/api/config` and `/api/health/live` needs settings; until they arrive the answer is 503. */
export function requireSettings(s: Services): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const settings = s.settings.current();
    if (!settings) return fail(c, "unavailable", { detail: "not-configured", retryAfter: 10 });
    c.set("settings", settings);
    await next();
  };
}

/**
 * Opens the session cookie, re-checks the token when the last check is older than five minutes, re-seals a day-old
 * seal, and clears a cookie that no longer works. Jellyfin being down keeps the session (the check is retried).
 */
export function requireSession(s: Services): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const sealer = s.sealer();
    if (!sealer) return fail(c, "unavailable", { detail: "not-configured" });
    const net = c.get("net");
    const now = s.now();
    const session = readSession(c, sealer, net.https, now, s.cookieTag);
    if (!session || s.tokens.isRevoked(session.token)) {
      if (hasSessionCookie(c, net.https, s.cookieTag)) clearSession(c, net.https, s.cookieTag);
      return fail(c, "unauthorized");
    }
    // Made with a Loge password that has been changed since: whoever still has the device is out. A session from before
    // the count started may be one of those, so the first change (from 0) ends it, too.
    const epoch = c.get("settings").loge?.epoch;
    const made = session.loge === undefined ? 0 : session.loge;
    if (made !== null && epoch !== undefined && made !== epoch) {
      s.jellyfin.logout(authOf(session, net.ip)).catch(() => null);
      s.logger.info("session.ended", { user: session.name, reason: "loge-password-changed" });
      return endSession(s, c, session);
    }
    let current: Session = session;
    let dirty = false;
    if (now - session.checkedAt > CHECK_EVERY_MS) {
      const result = await s.tokens.check(session, addressFor(c, session.userId), now);
      if (result.status === "revoked") {
        clearSession(c, net.https, s.cookieTag);
        return fail(c, "unauthorized");
      }
      if (result.status === "ok") {
        current = { ...current, name: result.user.name, isAdmin: result.user.isAdmin, checkedAt: now };
        dirty = true;
      }
    }
    if (dirty && now - current.issuedAt > RESEAL_AFTER_MS) current = { ...current, issuedAt: now };
    if (dirty) writeSession(c, sealer, net.https, current, s.cookieTag);
    c.set("session", current);
    await next();
  };
}

/** After Jellyfin answered 401 to the session's token: the token is dead, so the session ends here too. */
export function endSession(s: Services, c: Context<AppEnv>, session = c.get("session")): Response {
  s.tokens.revoke(session.token, s.now());
  clearSession(c, c.get("net").https, s.cookieTag);
  return fail(c, "unauthorized");
}
