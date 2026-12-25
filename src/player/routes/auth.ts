// Sign-in with the Loge login or a Jellyfin account (docs/player.md §2.4), the "Open" hand-off from the panel, sign-out
// and "who am I" (§0.3 D4, D8). There are no accounts of the player's own: the panel says who has the Loge login,
// Jellyfin everything else, and every session is a Jellyfin session.
import { type Context, Hono } from "hono";
import {
  HandoffLoginSchema,
  LoginRequestSchema,
  LogoutRequestSchema,
  type Me,
  type Ok,
  type PlayerSettings,
  type Profiles,
} from "../contracts.ts";
import { addressFor, noteVisitor, profileNamed, profileOf, showsProfiles, usable } from "../household.ts";
import { fail, readJson, UpstreamError, upstreamFail } from "../http.ts";
import { browserFamily, type Device, type JellyfinUser } from "../jellyfin.ts";
import { limitKey } from "../net.ts";
import { askPanel } from "../panel.ts";
import type { LoginAttempt } from "../ratelimit.ts";
import type { AppEnv, Services } from "../services.ts";
import { authOf, clearSession, newDeviceId, type Session, writeSession } from "../session.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const toMe = (s: Session, settings: PlayerSettings, profiles: boolean): Me => ({
  userId: s.userId,
  name: s.name,
  isAdmin: s.isAdmin,
  panelUrl: s.isAdmin ? settings.panelUrl : null,
  requests: profileOf(settings, s.userId)?.requests ?? true,
  keep: profileOf(settings, s.userId)?.keep ?? true,
  profiles,
});

/** `GET /api/profiles`: who can be picked on the sign-in page. Names of a household are for the household. */
export function profileRoutes(s: Services): Hono<AppEnv> {
  return new Hono<AppEnv>().get("/", (c) => {
    const settings = c.get("settings");
    noteVisitor(c, s.visitors);
    return c.json({
      profiles: (showsProfiles(c, settings) ? settings.profiles : []).map((p) => ({
        name: p.name,
        ask: p.lock !== "open",
      })),
    } satisfies Profiles);
  });
}

export function authRoutes(s: Services): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  /** `loge`: the count of Loge passwords for a sign-in with one, null for any other (session.ts). */
  const signedIn = (
    c: Context<AppEnv>,
    token: string,
    user: JellyfinUser,
    device: Device,
    loge: number | null,
  ): Response => {
    const settings = c.get("settings");
    const sealer = s.sealer();
    if (!sealer) return fail(c, "unavailable", { detail: "not-configured" });
    const now = s.now();
    const session: Session = {
      v: 1,
      token,
      userId: user.id,
      name: user.name,
      isAdmin: user.isAdmin,
      device: device.device,
      deviceId: device.deviceId,
      checkedAt: now,
      issuedAt: now,
      loge,
    };
    writeSession(c, sealer, c.get("net").https, session, s.cookieTag);
    return c.json(toMe(session, settings, showsProfiles(c, settings)));
  };

  /** A code from the panel becomes a session: checked with Jellyfin once more. */
  const redeem = async (c: Context<AppEnv>, code: string): Promise<Response> => {
    const net = c.get("net");
    const handoff = s.handoffs.redeem(code);
    if (!handoff) return fail(c, "unauthorized", { detail: "code" });
    const device = { device: browserFamily(c.req.header("user-agent")), deviceId: handoff.deviceId };
    // the Loge password was changed after the panel made this code
    // (read anew: the panel may just have said so while handing over this very code)
    const loge = s.settings.current()?.loge;
    if (loge && typeof handoff.loge === "number" && handoff.loge !== loge.epoch) {
      s.jellyfin.logout({ ...device, token: handoff.token }).catch(() => null);
      s.logger.warn("handoff.refused", { ip: net.ip, reason: "loge-password-changed" });
      return fail(c, "unauthorized", { detail: "code" });
    }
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
    s.logger.info("handoff.ok", { ip: net.ip, user: me.user.name });
    return signedIn(c, handoff.token, me.user, device, handoff.loge ?? null);
  };

  /**
   * Wrong name or password: counted once, whoever was asked, and the same answer for every name. It leaves on a full
   * second after the question came in, so its time does not tell either how many were asked.
   */
  const refuse = async (c: Context<AppEnv>, attempt: LoginAttempt, asked: number, detail?: string) => {
    attempt.fail();
    const d = s.failureDelayMs;
    if (d > 0) await sleep(d - ((performance.now() - asked) % d));
    return fail(c, "invalid-credentials", detail ? { detail } : {});
  };

  routes.post("/login", async (c) => {
    const asked = performance.now();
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
      const settings = c.get("settings");
      // The Loge login first: Jellyfin never sees that password, and does not count it as a wrong one for its own user
      // of the same name.
      const panel = await askPanel(s.fetch, settings.loge, s.token, username, password);
      if (panel.is === "code") {
        const res = await redeem(c, panel.code);
        if (res.ok) attempt.succeed();
        // the password was right: what went wrong after that is not for the person to correct
        return res.status === 401 ? fail(c, "upstream-error", { upstream: "jellyfin", detail: "session" }) : res;
      }
      // Too many tries for this name at the panel. Nobody looked at the password, so it counts for nothing and goes nowhere
      // else: it may be the Loge password, which is none of Jellyfin's business. The same for every name.
      if (panel.is === "limited") {
        s.logger.warn("login.panel-limited", { ip: net.ip, upstream: "panel" });
        return fail(c, "rate-limited", { retryAfter: panel.retryAfterS, detail: "loge-login-unavailable" });
      }
      // the right password, but no session: an adopted Jellyfin with Quick Connect switched off may still know this name
      // and password itself, so it is asked as well before the page hears about it
      const noSession = panel.is === "failed";
      if (noSession) s.logger.warn("login.no-session", { ip: net.ip, upstream: "panel" });
      // the page can say that the Loge login was not looked at; true for every name, so it gives none away
      const unseen = panel.is === "unreachable" ? "loge-login-unavailable" : undefined;
      if (unseen) s.logger.warn("login.panel-unreachable", { ip: net.ip, upstream: "panel" });

      const device = { device: browserFamily(c.req.header("user-agent")), deviceId: newDeviceId() };
      const profile = profileNamed(settings, username);
      if (profile && !usable(c, settings, profile)) {
        s.logger.warn("login.home-only", { ip: net.ip });
        return await refuse(c, attempt, asked, unseen);
      }
      let result: Awaited<ReturnType<typeof s.jellyfin.authenticateByName>>;
      try {
        const seen = profile ? addressFor(c, profile.userId) : net.ip;
        result = await s.jellyfin.authenticateByName(username, password, device, seen);
      } catch (err) {
        if (!(err instanceof UpstreamError)) throw err;
        // The panel did have a verdict. Without counting it, a Jellyfin that is down would leave the Loge password open
        // to any number of guesses.
        if (panel.is === "no") attempt.fail();
        s.logger.warn("login.upstream-failed", {
          ip: net.ip,
          upstream: "jellyfin",
          reason: err.kind,
          ...(err.status !== undefined ? { upstreamStatus: err.status } : {}),
        });
        return upstreamFail(c, err);
      }
      if (!result.ok) {
        // No user name in the log: people type passwords into the wrong field.
        s.logger.warn("login.failed", { ip: net.ip, upstream: "jellyfin" });
        if (noSession) return fail(c, "upstream-error", { upstream: "jellyfin", detail: "session" });
        return await refuse(c, attempt, asked, unseen);
      }
      attempt.succeed();
      s.logger.info("login.ok", { ip: net.ip, user: result.user.name, detail: device.device });
      return signedIn(c, result.token, result.user, device, null);
    } finally {
      // No verdict (an outage, a throw): the reservation counts nothing. A no-op once settled.
      attempt.release();
    }
  });

  // The code from "Open" in the panel: a Jellyfin session the panel made by Quick Connect, checked here once more.
  routes.post("/handoff", async (c) => {
    const budget = s.handoffLimit.take(limitKey(c.get("net").ip), 1, 20);
    if (budget.blocked) return fail(c, "rate-limited", { retryAfter: budget.retryAfterS });
    const body = await readJson(c, HandoffLoginSchema);
    if (!body.ok) return body.res;
    return redeem(c, body.data.code);
  });

  // These two need a session; server.ts asks for one on every route not in PUBLIC_API.
  routes.post("/logout", async (c) => {
    const body = await readJson(c, LogoutRequestSchema);
    if (!body.ok) return body.res;
    const session = c.get("session");
    try {
      const status = await s.jellyfin.logout(authOf(session, addressFor(c, session.userId)));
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
    clearSession(c, c.get("net").https, s.cookieTag);
    return c.json({ ok: true } satisfies Ok);
  });

  routes.get("/me", (c) => {
    const settings = c.get("settings");
    return c.json(toMe(c.get("session"), settings, showsProfiles(c, settings)));
  });

  return routes;
}
