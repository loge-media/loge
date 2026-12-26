// The player's own guards (docs/player.md §0.3 D6, D7): who is asking and over what, the host names it answers for,
// CSRF for writes, the session, and the headers on every answer.
import type { Context, MiddlewareHandler } from "hono";
import { appTokenOf } from "./app-devices.ts";
import { addressFor, reachable } from "./household.ts";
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
export function securityHeaders(s: Services): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    const h = c.res.headers;
    h.set("X-Content-Type-Options", "nosniff");
    if (c.get("net")?.https && s.settings.current()?.hsts !== false)
      h.set("Strict-Transport-Security", "max-age=31536000");
    if (isMediaPath(c.req.path)) return;
    h.set("Referrer-Policy", "same-origin");
    h.set("X-Frame-Options", "DENY");
    const type = h.get("Content-Type") ?? "";
    if (c.req.path.startsWith("/api/")) {
      // A poster from the request search or the suggestions may be cached by the browser; everything else under /api is per user.
      if (
        !h.has("Cache-Control") ||
        !/^\/api\/((requests|suggestions)\/image\/|downloads\/[^/]+\/file$)/.test(c.req.path)
      )
        h.set("Cache-Control", "no-store");
      if (!h.has("Content-Security-Policy")) h.set("Content-Security-Policy", CSP);
    } else if (type.startsWith("text/html")) {
      h.set("Content-Security-Policy", CSP);
    }
  };
}

export const isMediaPath = (path: string): boolean => path === "/jf" || path.toLowerCase().startsWith("/jf/");

const SIGN_IN: ReadonlySet<string> = new Set(["/api/auth/login", "/api/auth/handoff", "/api/auth/proof"]);
const SIGN_OUT = "/api/auth/logout";

const JSON_TYPE = /^application\/json\s*(;|$)/i;

/**
 * CSRF for every write below `/api`: `Sec-Fetch-Site: same-origin`, or without that header an `Origin` equal to this
 * request's own origin (`null` and a missing `Origin` are refused); plus `Content-Type: application/json`, which no
 * cross-site form or beacon can send without a preflight. Browsers send no `Sec-Fetch-*` to plain-HTTP LAN addresses,
 * so the `Origin` rule is the usual one there.
 *
 * Loge's apps are no web pages. A request with an app's token needs no origin: no page can add that header without a
 * preflight, which nothing here answers, and the cookie does not count next to it (`requireSession`). To get the token
 * an app signs in with neither header, which no browser does; the route then wants `client: "app"` and sets no cookie. So
 * does its question who is there (`/api/auth/proof`), which changes nothing.
 * A token sent along with a sign-in counts for nothing: nobody has looked at it yet.
 */
export function csrf(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const method = c.req.method;
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
    const signIn = SIGN_IN.has(c.req.path);
    if ((signIn || !appTokenOf(c.req.header("authorization"))) && !sameOrigin(c, c.get("net"))) {
      if (!signIn || c.req.header("origin") !== undefined || c.req.header("sec-fetch-site") !== undefined)
        return fail(c, "forbidden", { detail: "origin" });
      c.set("noBrowser", true);
    }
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
 * Whose request this is: an app's by the ticket in a film's address or by its token, else a browser's by its cookie.
 * Only the first of these that is there counts, also when it is no good.
 */
export function sessionOf(s: Services, c: Context<AppEnv>): Session | null {
  const net = c.get("net");
  const token = appTokenOf(c.req.header("authorization"));
  const ticket = c.get("ticket");
  let session: Session | null;
  if (token || ticket !== undefined) {
    const app = ticket === undefined ? s.apps.find(token ?? "") : ticket && s.apps.opened(ticket);
    if (app) c.set("app", { id: app.id, ended: app.ended });
    session = app ? app.session : null;
  } else {
    const sealer = s.sealer();
    session = sealer && readSession(c, sealer, net.https, s.now(), s.cookieTag);
  }
  return session && !s.tokens.isRevoked(session.token) ? session : null;
}

/** Takes the sign-in away from whoever asks: the app's device, or the browser's cookie, with the downloads it wanted. */
export function forget(s: Services, c: Context<AppEnv>, session: Session | null): void {
  const app = c.get("app");
  if (!app && session) s.downloads.signedOut(session.deviceId);
  if (app) s.apps.remove(app.id);
  else if (c.get("ticket") === undefined && !appTokenOf(c.req.header("authorization"))) {
    const { https } = c.get("net");
    if (hasSessionCookie(c, https, s.cookieTag)) clearSession(c, https, s.cookieTag);
  }
}

/**
 * Opens the session (`sessionOf`), re-checks the token when the last check is older than five minutes, re-seals a day-old
 * seal, and clears a cookie that no longer works. Jellyfin being down keeps the session (the check is retried).
 */
export function requireSession(s: Services): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const sealer = s.sealer();
    if (!sealer) return fail(c, "unavailable", { detail: "not-configured" });
    const net = c.get("net");
    const now = s.now();
    const session = sessionOf(s, c);
    if (!session) {
      forget(s, c, null);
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
    // A phone leaves the house every day. Asked from there, Jellyfin would refuse a profile without a real password,
    // which looks like a dead token and would sign the app out for good.
    const app = c.get("app");
    // Signing out works from everywhere, whatever Jellyfin makes of the account right now.
    if (app && c.req.path === SIGN_OUT) {
      c.set("session", session);
      return next();
    }
    if (app && !reachable(c, session.userId)) return fail(c, "forbidden", { detail: "home-only" });
    let current: Session = session;
    let dirty = false;
    if (now - session.checkedAt > CHECK_EVERY_MS) {
      const result = await s.tokens.check(session, addressFor(c, session.userId), now);
      // An account with set hours, or one for home only in Jellyfin: the app waits and keeps its sign-in. Asked anew with
      // every request, so nothing opens before Jellyfin agrees, and a film that is running ends.
      if (result.status === "refused" && app) {
        s.apps.interrupt(app.id);
        return fail(c, "forbidden", { detail: "not-now" });
      }
      if (result.status === "refused") return endSession(s, c, session);
      if (result.status === "revoked") {
        forget(s, c, session);
        return fail(c, "unauthorized");
      }
      if (result.status === "ok") {
        current = { ...current, name: result.user.name, isAdmin: result.user.isAdmin, checkedAt: now };
        dirty = true;
      }
    }
    if (dirty && now - current.issuedAt > RESEAL_AFTER_MS) current = { ...current, issuedAt: now };
    if (dirty && app) s.apps.update(app.id, current);
    else if (dirty) writeSession(c, sealer, net.https, current, s.cookieTag);
    c.set("session", current);
    await next();
  };
}

/** After Jellyfin answered 401 to the session's token: the token is dead, so the session ends here too. */
export function endSession(s: Services, c: Context<AppEnv>, session = c.get("session")): Response {
  s.tokens.revoke(session.token, s.now());
  forget(s, c, session);
  return fail(c, "unauthorized");
}
