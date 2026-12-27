// Sign-in with the Loge login or a Jellyfin account (docs/player.md §2.4), the "Open" hand-off from the panel, sign-out
// and "who am I" (§0.3 D4, D8). There are no accounts of the player's own: the panel says who has the Loge login,
// Jellyfin everything else, and every session is a Jellyfin session.
import { type Context, Hono } from "hono";
import {
  type AppSignIn,
  type Devices,
  HandoffLoginSchema,
  LoginRequestSchema,
  LogoutRequestSchema,
  type Me,
  type Ok,
  type PlayerSettings,
  type Profiles,
  type Proof,
  ProofRequestSchema,
} from "../contracts.ts";
import {
  addressFor,
  noteVisitor,
  placeOf,
  profileNamed,
  profileOf,
  showsProfiles,
  straightFromHome,
  usable,
} from "../household.ts";
import { fail, readJson, UpstreamError, upstreamFail } from "../http.ts";
import { browserFamily, type Device, type JellyfinUser } from "../jellyfin.ts";
import { limitKey } from "../net.ts";
import { askPanel } from "../panel.ts";
import type { LoginAttempt } from "../ratelimit.ts";
import { forget } from "../security.ts";
import type { AppEnv, Services } from "../services.ts";
import { authOf, newDeviceId, type Session, writeSession } from "../session.ts";

/** From one address: an app asks after its start and after a change of network, and Docker may hide who is who. */
const PROOFS_PER_MINUTE = 120;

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

  /**
   * For an app its own token in the answer, for a browser the cookie. `loge`: the count of Loge passwords for a sign-in
   * with one, null for any other (session.ts).
   */
  const signedIn = (
    c: Context<AppEnv>,
    token: string,
    user: JellyfinUser,
    device: Device,
    app: boolean,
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
    const me = toMe(session, settings, showsProfiles(c, settings));
    if (app) return c.json({ ...s.apps.add(session, device.device), me } satisfies AppSignIn);
    writeSession(c, sealer, c.get("net").https, session, s.cookieTag);
    return c.json(me);
  };

  /** The name of the device: what an app says it is, or the browser. Null for a caller that is neither (security.ts). */
  const deviceOf = (c: Context<AppEnv>, body: { client?: "app" | undefined; device?: string | undefined }) =>
    body.client === "app"
      ? { app: true, name: body.device ?? "Loge app" }
      : c.get("noBrowser")
        ? null
        : { app: false, name: browserFamily(c.req.header("user-agent")) };

  /** A code from the panel becomes a session: checked with Jellyfin once more. */
  const redeem = async (c: Context<AppEnv>, code: string, on: { app: boolean; name: string }): Promise<Response> => {
    const net = c.get("net");
    const handoff = s.handoffs.redeem(code);
    if (!handoff) return fail(c, "unauthorized", { detail: "code" });
    const device = { device: on.name, deviceId: handoff.deviceId };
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
    return signedIn(c, handoff.token, me.user, device, on.app, handoff.loge ?? null);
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
    const on = deviceOf(c, body.data);
    if (!on) return fail(c, "forbidden", { detail: "origin" });
    const net = c.get("net");
    const ip = limitKey(net.ip);

    // Check and reserve in one step, so parallel guesses count while they wait for Jellyfin. A blocked attempt never
    // reaches Jellyfin, so guesses from addresses the user never signed in from do not set off an adopted Jellyfin's
    // own lockout; an address they did sign in from is only held to its own limit, and home has a count of its own
    // (ratelimit.ts says why).
    const gate = s.logins.begin(ip, username, placeOf(c, c.get("settings")) === "home");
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
        const res = await redeem(c, panel.code, on);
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

      const device = { device: on.name, deviceId: newDeviceId() };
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
      return signedIn(c, result.token, result.user, device, on.app, null);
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
    const on = deviceOf(c, body.data);
    if (!on) return fail(c, "forbidden", { detail: "origin" });
    return redeem(c, body.data.code, on);
  });

  // An app at an address in the home network, before it sends its token there (docs/player.md §2.4.3).
  routes.post("/proof", async (c) => {
    const net = c.get("net");
    const budget = s.proofLimit.take(limitKey(net.ip), 1, PROOFS_PER_MINUTE);
    if (budget.blocked) return fail(c, "rate-limited", { retryAfter: budget.retryAfterS });
    const body = await readJson(c, ProofRequestSchema);
    if (!body.ok) return body.res;
    if (!straightFromHome(c, await s.proxies.addresses())) return fail(c, "forbidden", { detail: "not-direct" });
    // Another device at home could call itself Loge and pass the question on under its own address: that one gets nothing.
    const own = c.get("settings").addresses.filter((a) => a.kind === "home");
    if (own.length && !own.some((a) => a.url === net.origin)) return fail(c, "forbidden", { detail: "address" });
    // Not a 401, which would mean "forget the token": the app cannot know yet who is talking.
    const proof = s.apps.prove(body.data.device, net.origin, body.data.challenge);
    if (!proof) return fail(c, "not-found", { detail: "device" });
    return c.json({ proof } satisfies Proof);
  });

  // These need a session; server.ts asks for one on every route not in PUBLIC_API.
  routes.post("/logout", async (c) => {
    const body = await readJson(c, LogoutRequestSchema);
    if (!body.ok) return body.res;
    const session = c.get("session");
    await s.downloads.release(session);
    try {
      // Without the visitor's address: Jellyfin refuses some accounts everything from outside, also this.
      const status = await s.jellyfin.logout(authOf(session));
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
    forget(s, c, session);
    return c.json({ ok: true } satisfies Ok);
  });

  routes.get("/devices", (c) =>
    c.json({ devices: s.apps.list(c.get("session").userId, c.get("app")?.id) } satisfies Devices),
  );

  routes.delete("/devices/:id", (c) => {
    const { userId, name } = c.get("session");
    const gone = s.apps.remove(c.req.param("id"), userId);
    if (!gone) return fail(c, "not-found");
    s.logger.info("device.signed-out", { user: name });
    // best effort: nobody holds Jellyfin's token any more
    const { session } = gone;
    if (session) {
      const ip = addressFor(c, userId);
      s.downloads
        .release(session)
        .then(() => s.jellyfin.logout(authOf(session, ip)))
        .catch(() => null);
    }
    if (!gone.saved) return fail(c, "internal", { detail: "not-saved" });
    return c.json({ ok: true } satisfies Ok);
  });

  routes.get("/me", (c) => {
    const settings = c.get("settings");
    return c.json(toMe(c.get("session"), settings, showsProfiles(c, settings)));
  });

  return routes;
}
