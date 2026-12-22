// Sign-in with the Jellyfin user name and password, the "Open" hand-off from the panel, sign-out and "who am I"
// (docs/player.md §2.4, §0.3 D4, D8). There are no accounts of the player's own: who may sign in is Jellyfin's call.
import { Hono } from "hono";
import {
  HandoffLoginSchema,
  LoginRequestSchema,
  LogoutRequestSchema,
  type Me,
  type Ok,
  type PlayerSettings,
  type Profiles,
} from "../contracts.ts";
import { atHome, profileNamed, profileOf } from "../household.ts";
import { fail, readJson, UpstreamError, upstreamFail } from "../http.ts";
import { browserFamily } from "../jellyfin.ts";
import { limitKey } from "../net.ts";
import type { AppEnv, Services } from "../services.ts";
import { authOf, clearSession, newDeviceId, type Session, writeSession } from "../session.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const toMe = (s: Session, settings: PlayerSettings, home: boolean): Me => ({
  userId: s.userId,
  name: s.name,
  isAdmin: s.isAdmin,
  panelUrl: s.isAdmin ? settings.panelUrl : null,
  requests: profileOf(settings, s.userId)?.requests ?? true,
  keep: profileOf(settings, s.userId)?.keep ?? true,
  profiles: home && settings.profiles.length > 0,
});

/** `GET /api/profiles`: who can be picked on the sign-in page. Names of a household are for the household. */
export function profileRoutes(): Hono<AppEnv> {
  return new Hono<AppEnv>().get("/", (c) => {
    const settings = c.get("settings");
    const home = atHome(c, c.get("net"), settings);
    return c.json({
      profiles: (home ? settings.profiles : []).map((p) => ({ name: p.name, ask: p.lock !== "open" })),
    } satisfies Profiles);
  });
}

export function authRoutes(s: Services): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.post("/login", async (c) => {
    const body = await readJson(c, LoginRequestSchema);
    if (!body.ok) return body.res;
    const { username, password } = body.data;
    const net = c.get("net");
    const ip = limitKey(net.ip);

    // Check and reserve in one step, so parallel guesses count while they wait for Jellyfin. A blocked attempt never
    // reaches Jellyfin, so guesses from addresses the user never signed in from do not set off an adopted Jellyfin's
    // own lockout; an address they did sign in from is only held to its own limit (ratelimit.ts says why).
    const gate = s.logins.begin(ip, username);
    if (gate.blocked) {
      s.logger.warn("login.blocked", { ip: net.ip, reason: gate.reason });
      return fail(c, "rate-limited", { retryAfter: gate.retryAfterS });
    }
    const { attempt } = gate;
    try {
      const device = { device: browserFamily(c.req.header("user-agent")), deviceId: newDeviceId() };
      const settings = c.get("settings");
      const profile = profileNamed(settings, username);
      if (profile && profile.lock !== "password" && !atHome(c, net, settings)) {
        attempt.fail();
        s.logger.warn("login.home-only", { ip: net.ip });
        if (s.failureDelayMs > 0) await sleep(s.failureDelayMs);
        return fail(c, "invalid-credentials");
      }
      let result: Awaited<ReturnType<typeof s.jellyfin.authenticateByName>>;
      try {
        result = await s.jellyfin.authenticateByName(username, password, device, net.ip);
      } catch (err) {
        if (!(err instanceof UpstreamError)) throw err;
        s.logger.warn("login.upstream-failed", {
          ip: net.ip,
          upstream: "jellyfin",
          reason: err.kind,
          ...(err.status !== undefined ? { upstreamStatus: err.status } : {}),
        });
        return upstreamFail(c, err);
      }
      if (!result.ok) {
        attempt.fail();
        // No user name in the log: people type passwords into the wrong field.
        s.logger.warn("login.failed", { ip: net.ip, upstream: "jellyfin" });
        if (s.failureDelayMs > 0) await sleep(s.failureDelayMs);
        return fail(c, "invalid-credentials");
      }
      attempt.succeed();
      const now = s.now();
      const session: Session = {
        v: 1,
        token: result.token,
        userId: result.user.id,
        name: result.user.name,
        isAdmin: result.user.isAdmin,
        ...device,
        checkedAt: now,
        issuedAt: now,
      };
      const sealer = s.sealer();
      if (!sealer) return fail(c, "unavailable", { detail: "not-configured" });
      writeSession(c, sealer, net.https, session, s.cookieTag);
      s.logger.info("login.ok", { ip: net.ip, user: session.name, detail: device.device });
      return c.json(toMe(session, c.get("settings"), atHome(c, net, c.get("settings"))));
    } finally {
      // No verdict (an outage, a throw): the reservation counts nothing. A no-op once settled.
      attempt.release();
    }
  });

  // The code from "Open" in the panel: a Jellyfin session the panel made by Quick Connect, checked here once more.
  routes.post("/handoff", async (c) => {
    const net = c.get("net");
    const budget = s.handoffLimit.take(limitKey(net.ip), 1, 20);
    if (budget.blocked) return fail(c, "rate-limited", { retryAfter: budget.retryAfterS });
    const body = await readJson(c, HandoffLoginSchema);
    if (!body.ok) return body.res;
    const code = body.data.code;
    const handoff = s.handoffs.redeem(code);
    if (!handoff) return fail(c, "unauthorized", { detail: "code" });
    const device = { device: browserFamily(c.req.header("user-agent")), deviceId: handoff.deviceId };
    let me: Awaited<ReturnType<typeof s.jellyfin.me>>;
    try {
      me = await s.jellyfin.me({ token: handoff.token, ...device, ip: net.ip });
    } catch (err) {
      // Jellyfin did not answer: not the code's fault, so it stays usable for the page's next try (until it expires).
      s.handoffs.restore(code, handoff);
      if (!(err instanceof UpstreamError)) throw err;
      return upstreamFail(c, err);
    }
    if (!me.ok || me.user.id !== handoff.userId) {
      // A session for someone else is of no use to anyone here; a dead one costs nothing to sign out.
      if (me.ok) void s.jellyfin.logout({ ...device, token: handoff.token }).catch(() => null);
      s.logger.warn("handoff.refused", {
        ip: net.ip,
        upstream: "jellyfin",
        ...(me.ok ? {} : { upstreamStatus: me.status }),
      });
      return fail(c, "unauthorized", { detail: "token" });
    }
    const now = s.now();
    const session: Session = {
      v: 1,
      token: handoff.token,
      userId: me.user.id,
      name: me.user.name,
      isAdmin: me.user.isAdmin,
      ...device,
      checkedAt: now,
      issuedAt: now,
    };
    const sealer = s.sealer();
    if (!sealer) return fail(c, "unavailable", { detail: "not-configured" });
    writeSession(c, sealer, net.https, session, s.cookieTag);
    s.logger.info("handoff.ok", { ip: net.ip, user: session.name });
    return c.json(toMe(session, c.get("settings"), atHome(c, net, c.get("settings"))));
  });

  // These two need a session; server.ts asks for one on every route not in PUBLIC_API.
  routes.post("/logout", async (c) => {
    const body = await readJson(c, LogoutRequestSchema);
    if (!body.ok) return body.res;
    const session = c.get("session");
    const net = c.get("net");
    try {
      const status = await s.jellyfin.logout(authOf(session, net.ip));
      s.logger.info("logout", { user: session.name, upstream: "jellyfin", upstreamStatus: status });
    } catch (err) {
      // The cookie goes anyway; the device can still be removed in Jellyfin's dashboard.
      s.logger.warn("logout.upstream-failed", {
        user: session.name,
        upstream: "jellyfin",
        reason: err instanceof UpstreamError ? err.kind : "error",
      });
    }
    s.tokens.revoke(session.token, s.now());
    clearSession(c, net.https, s.cookieTag);
    return c.json({ ok: true } satisfies Ok);
  });

  routes.get("/me", (c) => {
    const settings = c.get("settings");
    return c.json(toMe(c.get("session"), settings, atHome(c, c.get("net"), settings)));
  });

  return routes;
}
