// UX4: opening a service from the panel signs the user in (see src/front.ts for what Caddy does in front).
//
//   GET  /api/sso/verify?service=sonarr   Caddy's forward_auth for the *arr apps: 200 with a Loge session, else a redirect
//                                         to the panel's sign-in (pages) or 401 (everything else)
//   GET  /api/open/:service[?path=/x]     the panel's "Open" link: to the sign-in page on the service's own origin, with
//                                         a one-time code
//   GET  /.loge/signin(.js)               the sign-in page on the service's origin (Caddy hands /.loge/* to the panel)
//   GET  /api/open/player                 the player (B2.3): the panel makes the Jellyfin session itself, hands it to the
//                                         player's internal listener and sends the browser to the player's
//                                         /auth/handoff#code=… page; no /.loge/ on the player's origin, and the player
//                                         never sees or accepts the panel's cookie. With ?path=/login ("Watch now") the
//                                         page asks who is watching first, and uses the code only where it cannot ask
//   POST /api/player/sign-in              the player asks whether what somebody typed there is the Loge login (its own
//                                         token, never a browser): a one-time code like the one above, or none
//   POST /.loge/signin                    code or Loge session → a Jellyfin session through Quick Connect, written into
//                                         Jellyfin's localStorage by the page; a Seerr session cookie on Seerr's origin;
//                                         or the login cookie of Sonarr, Radarr, Prowlarr or Bazarr, whose own login is
//                                         on behind Caddy (#27): the panel logs in there with the services' login
//
// The panel's session cookie is host-only, and browsers send cookies to every port of a host, so on the LAN (panel on
// :8080, services on their ports, one host name) the session reaches Caddy's ports without any exchange. With an own
// domain (watch.example.com) it does not; there the one-time code carries the sign-in over. From a panel on HTTPS the
// session does not reach a plain http port either; the *arr apps, which have no other, take the pass that goes along
// with it (APPS_COOKIE in auth.ts).
import { randomBytes } from "node:crypto";
import { type Context, Hono } from "hono";
import { versions } from "../catalog.ts";
import { type Config, publicHost } from "../config.ts";
import { type Ctx, Secrets } from "../ctx.ts";
import { makeCtx } from "../engine.ts";
import { FRONT, fronted, opens, SIGNIN_PREFIX } from "../front.ts";
import { leftOut } from "../front-door.ts";
import { http, json } from "../http.ts";
import { HandoffCodeSchema, PanelSignInSchema } from "../player/contracts.ts";
import { WindowLimiter } from "../player/ratelimit.ts";
import { tokenMatches } from "../player/routes/internal.ts";
import { pluginHosts, services, siteHosts } from "../plugins/index.ts";
import { PLAYER_PORT } from "../plugins/player.ts";
import { tailnetUrls } from "../plugins/tailnet.ts";
import type { Store } from "../secrets.ts";
import { OWNED_KEY, type Owned } from "../tailscale.ts";
import { apiKey as jellyfinKey, jfHeaders } from "../wire/jellyfin.ts";
import { TOKEN as PLAYER_TOKEN, internalUrl as playerInternal } from "../wire/player.ts";
import type { PanelAuth } from "./auth.ts";

/** What signing in to a service needs; replaced in tests. */
export interface SignIn {
  jellyfin(user: string, device: Device): Promise<JellyfinSession>;
  /** Set-Cookie headers of a Seerr session */
  seerr(user: string): Promise<string[]>;
  /** Set-Cookie headers of a login to Sonarr, Radarr, Prowlarr or Bazarr with the services' login */
  app(service: string): Promise<string[]>;
  /**
   * B2.3: a Jellyfin session for the player, made by Quick Connect for its own device id and handed to the player's
   * internal listener; the answer is the one-time code the browser redeems on the player's origin (docs/player.md D4).
   * `epoch`: the count of Loge passwords (auth.ts) before the user was checked, so a code never outlives a change.
   */
  player(user: string, epoch: number): Promise<{ code: string }>;
}

export interface Device {
  id: string;
  name: string;
}

export interface JellyfinSession {
  serverId: string;
  serverName: string;
  userId: string;
  accessToken: string;
}

export interface SsoDeps {
  dataDir: string;
  store: Store;
  auth: PanelAuth;
  config: () => Config | undefined;
  /** whether the request comes from Loge's Caddy (only then are X-Loge-Service and Host trusted) */
  fromCaddy: (c: Context) => Promise<boolean>;
  /** the host port the panel is published on */
  panelPort: () => Promise<number>;
  signIn?: SignIn;
}

const CODE_TTL_MS = 60_000;
/** Tries for one name the player may ask about in an hour: far more than its own limits let through. */
const PLAYER_TRIES = 200;

/** A path on the service to open after sign-in: absolute, on the same origin. */
export function safePath(p: string | undefined): string {
  if (!p?.startsWith("/") || p.startsWith("//") || /[\\\s]/.test(p)) return "/";
  return p;
}

/** Host name of a Host header value ("[::1]" stays in brackets, the port goes). */
export function hostnameOf(host: string | undefined): string | undefined {
  if (!host) return undefined;
  try {
    return new URL(`http://${host}`).hostname || undefined;
  } catch {
    return undefined;
  }
}

/** One-time codes for the own-domain case: single use, a minute, bound to one service and its origin. */
export class Codes {
  private readonly codes = new Map<string, { user: string; service: string; origin: string; until: number }>();
  private readonly now: () => number;
  constructor(now = () => Date.now()) {
    this.now = now;
  }
  issue(user: string, service: string, origin: string): string {
    for (const [k, v] of this.codes) if (v.until < this.now()) this.codes.delete(k);
    const code = randomBytes(24).toString("base64url");
    this.codes.set(code, { user, service, origin, until: this.now() + CODE_TTL_MS });
    return code;
  }
  take(code: string, service: string, origin: string): string | undefined {
    const c = this.codes.get(code);
    if (!c) return undefined;
    this.codes.delete(code);
    return c.until >= this.now() && c.service === service && c.origin === origin ? c.user : undefined;
  }
}

export const userOf = (s: { user: { name: string } } | null) =>
  s ? ((s.user as { username?: string }).username ?? s.user.name) : undefined;

/**
 * Both go into a header for Jellyfin: only what cannot break out of its quotes. Jellyfin's web app makes its id from the
 * browser's user agent, so it can be some hundred characters long.
 */
export const isDevice = (id: string, name: string) =>
  /^[A-Za-z0-9+/=_-]{8,1024}$/.test(id) && /^[A-Za-z0-9 ._()-]{1,64}$/.test(name);

export function buildSso(d: SsoDeps) {
  const { auth } = d;
  const codes = new Codes();
  const signIn = d.signIn ?? realSignIn(d);
  // The player counts wrong tries itself, per person and address (src/player/ratelimit.ts). This is only for one that no
  // longer does: a broken-into player may not try passwords as fast as the hash allows. Per name, so nobody from outside
  // can use it up for the Loge user, and for every name alike, so the answer does not tell which one that is. The Loge
  // user's count has a place of its own, where made-up names cannot push it out.
  const tries = {
    user: new WindowLimiter({ windowMs: 3_600_000 }),
    others: new WindowLimiter({ windowMs: 3_600_000 }),
  };

  /** The panel's address as seen from this host name: its domain host with an own domain, else the same host name. */
  const panelBase = async (cfg: Config | undefined, hostname: string): Promise<string> => {
    const domain = cfg?.access.mode === "domain" ? cfg.access.domain : undefined;
    const panel = cfg && publicHost(cfg, "panel");
    if (domain && panel && (hostname === domain || hostname.endsWith(`.${domain}`))) return `https://${panel}`;
    return `http://${hostname}:${await d.panelPort()}`;
  };
  const loginUrl = async (cfg: Config | undefined, hostname: string, service: string, path = "/") =>
    `${await panelBase(cfg, hostname)}/login?next=${encodeURIComponent(
      `/api/open/${service}${path === "/" ? "" : `?path=${encodeURIComponent(path)}`}`,
    )}`;

  /** The player's address for a browser that is on the panel at this host name. */
  const playerOrigin = (cfg: Config, host: string, https: boolean): string => {
    const site = siteHosts(cfg).find((h) => h.service === "player");
    if (https && site && (host === cfg.access.domain || host.endsWith(`.${cfg.access.domain}`)))
      return `https://${site.host}`;
    const tailnet = tailnetOrigins(cfg, d.store);
    if (tailnet.name === host && tailnet.urls.player) return tailnet.urls.player;
    const svc = services(cfg, new Secrets(d.store, cfg)).find((s) => s.id === "player");
    return `http://${host}:${svc?.lanPort ?? svc?.hostPort ?? PLAYER_PORT}`;
  };

  /** The fronted service's LAN port (its old host port, now Caddy's) in this config. */
  const lanPort = (cfg: Config, id: string): number | undefined =>
    services(cfg, new Secrets(d.store, cfg)).find((s) => s.id === id)?.lanPort;

  /**
   * Something else on the host has this port, and Caddy runs without it (src/front-door.ts): nobody is sent there, least
   * of all with a sign-in code.
   */
  const taken = (origin: string): string | undefined => {
    const port = Number(new URL(origin).port);
    return origin.startsWith("http://") && leftOut(d.store).includes(port)
      ? `port ${port} on this host is taken by something else, so this does not open. "Doctor" in the Loge panel says more.`
      : undefined;
  };

  return (
    new Hono()
      .get("/api/sso/verify", async (c) => {
        c.header("Cache-Control", "no-store");
        if (await auth.appsSession(c.req.raw.headers)) return c.text("ok");
        const service = c.req.query("service") ?? "";
        const host = hostnameOf(c.req.header("x-forwarded-host") ?? c.req.header("host"));
        const page =
          /text\/html/.test(c.req.header("accept") ?? "") && (c.req.header("x-forwarded-method") ?? "GET") === "GET";
        if (!page || !host || !opens(service)) return c.text("sign in to Loge first", 401);
        return c.redirect(await loginUrl(d.config(), host, service, safePath(c.req.header("x-forwarded-uri"))), 302);
      })
      .get("/api/open/player", async (c) => {
        c.header("Cache-Control", "no-store");
        const cfg = d.config();
        if (!cfg?.plugins.includes("player")) return c.text("the player is not switched on", 404);
        // A top-level GET that makes a player session: another site's link or a form would sign the visitor in to the
        // player as the panel's admin (login CSRF). Only a typed URL or bookmark (`none`), a link inside the panel
        // (`same-origin`), or a browser that sends no Fetch Metadata (plain-HTTP LAN addresses) gets one.
        const site = c.req.header("sec-fetch-site")?.trim().toLowerCase();
        if (site !== undefined && site !== "none" && site !== "same-origin")
          return c.text("open the player from the Loge panel", 403);
        const host = hostnameOf(c.req.header("host"));
        if (!host) return c.text("no Host header", 400);
        const epoch = auth.epoch();
        const user = userOf(await auth.session(c.req.raw.headers));
        const who = c.req.query("path") === "/login";
        if (!user)
          return c.redirect(`/login?next=${encodeURIComponent(`/api/open/player${who ? "?path=/login" : ""}`)}`, 302);
        const origin = playerOrigin(cfg, host, c.req.header("x-forwarded-proto") === "https");
        const not = taken(origin);
        if (not) return c.text(not, 409);
        let code: string;
        try {
          code = (await signIn.player(user, epoch)).code;
        } catch (e) {
          console.error(`sign-in player: ${(e as Error).message}`);
          return c.text(`could not sign you in to the player: ${(e as Error).message}`, 502);
        }
        console.log(`sign-in: ${user} → Loge player${via(c)}`);
        // in the fragment: it stays out of logs, proxies and Referer
        return c.redirect(`${origin}/auth/handoff#code=${encodeURIComponent(code)}${who ? "&who=1" : ""}`, 302);
      })
      .post("/api/player/sign-in", async (c) => {
        c.header("Cache-Control", "no-store");
        const cfg = d.config();
        const bearer = /^Bearer (\S+)$/.exec(c.req.header("authorization") ?? "")?.[1];
        if (!cfg?.plugins.includes("player") || !d.store.hasSecret(PLAYER_TOKEN))
          return c.json({ error: "the player is not switched on" }, 404);
        if (!tokenMatches(bearer, d.store.secret(PLAYER_TOKEN))) return c.json({ error: "for the player only" }, 401);
        const body = PanelSignInSchema.safeParse(await c.req.json().catch(() => null));
        if (!body.success) return c.json({ error: "bad request" }, 400);
        const { username, password } = body.data;
        const limit = auth.isUser(username)
          ? tries.user.take("user", 1, PLAYER_TRIES)
          : tries.others.take(username.trim().toLowerCase(), 1, PLAYER_TRIES);
        if (limit.blocked) {
          console.warn("sign-in player: too many tries for one name this hour, the player has to wait");
          c.header("Retry-After", String(limit.retryAfterS));
          return c.json({ error: "too many tries" }, 429);
        }
        const epoch = auth.epoch();
        const user = await auth.checkLogin(username, password);
        if (!user) return c.json({ code: null });
        try {
          const { code } = await signIn.player(user, epoch);
          console.log(`sign-in: ${user} → Loge player, with the Loge login`);
          return c.json({ code });
        } catch (e) {
          console.error(`sign-in player: ${(e as Error).message}`);
          return c.json({ error: (e as Error).message }, 502);
        }
      })
      .get("/api/open/:service", async (c) => {
        c.header("Cache-Control", "no-store");
        const id = c.req.param("service");
        const cfg = d.config();
        const path = safePath(c.req.query("path"));
        if (!cfg || !opens(id) || !fronted(cfg)) return c.text(`Loge does not sign in to "${id}" here`, 404);
        const port = lanPort(cfg, id);
        if (!port) return c.text(`${id} is not switched on`, 404);
        const user = userOf(await auth.session(c.req.raw.headers));
        const host = hostnameOf(c.req.header("host"));
        if (!host) return c.text("no Host header", 400);
        if (!user)
          return c.redirect(
            `/login?next=${encodeURIComponent(`/api/open/${id}${path === "/" ? "" : `?path=${encodeURIComponent(path)}`}`)}`,
            302,
          );
        // through the sign-in page on the service's origin: with an own domain on its host there; on the tailnet name
        // at the address Tailscale Serve publishes it on (services without one: their LAN port, which the tailnet
        // address reaches too); else on the LAN port
        const https = c.req.header("x-forwarded-proto") === "https";
        const site = siteHosts(cfg).find((h) => h.service === id);
        const tailnet = tailnetOrigins(cfg, d.store);
        const origin =
          https && site
            ? `https://${site.host}`
            : tailnet.name === host && tailnet.urls[id]
              ? tailnet.urls[id]
              : `http://${host}:${port}`;
        const not = taken(origin);
        if (not) return c.text(not, 409);
        const to = path === "/" ? "" : `&path=${encodeURIComponent(path)}`;
        return c.redirect(`${origin}${SIGNIN_PREFIX}/signin?code=${codes.issue(user, id, origin)}${to}`, 302);
      })
      // ------------------------------------------------ on the service's origin (through Caddy only)
      .use(`${SIGNIN_PREFIX}/*`, async (c, next) => {
        c.header("Cache-Control", "no-store");
        if (!(await d.fromCaddy(c))) return c.text("only through Loge's Caddy", 403);
        const svc = c.req.header("x-loge-service") ?? "";
        if (!opens(svc)) return c.text("no sign-in page for this service", 404);
        await next();
      })
      .get(`${SIGNIN_PREFIX}/signin`, (c) => c.html(page(c.req.header("x-loge-service") ?? "")))
      .get(`${SIGNIN_PREFIX}/signin.js`, (c) => c.body(SCRIPT, 200, { "Content-Type": "text/javascript" }))
      .post(`${SIGNIN_PREFIX}/signin`, async (c) => {
        const svc = c.req.header("x-loge-service") ?? "";
        const host = c.req.header("host") ?? "";
        const origin = `${c.req.header("x-forwarded-proto") === "https" ? "https" : "http"}://${host}`;
        // a page of another site must not sign the user in here (and cannot read the answer anyway)
        if (c.req.header("origin") !== origin || !/^application\/json/.test(c.req.header("content-type") ?? ""))
          return c.json({ error: "cross-site request refused" }, 403);
        let body: { code?: unknown; deviceId?: unknown; deviceName?: unknown };
        try {
          body = await c.req.json();
        } catch {
          return c.json({ error: "bad request" }, 400);
        }
        const user =
          (typeof body.code === "string" && body.code ? codes.take(body.code, svc, origin) : undefined) ??
          userOf(await (FRONT[svc] === "session" ? auth.appsSession : auth.session)(c.req.raw.headers));
        if (!user) {
          const name = hostnameOf(host);
          return c.json(
            { error: "sign in to Loge first", login: name ? await loginUrl(d.config(), name, svc) : null },
            401,
          );
        }
        try {
          if (svc === "jellyfin") {
            const id = typeof body.deviceId === "string" ? body.deviceId : "";
            const name = typeof body.deviceName === "string" ? body.deviceName : "";
            if (!isDevice(id, name)) return c.json({ error: "bad device" }, 400);
            const s = await signIn.jellyfin(user, { id, name });
            console.log(`sign-in: ${user} → Jellyfin (${name})${via(c)}`);
            return c.json(s);
          }
          const cookies = svc === "seerr" ? await signIn.seerr(user) : await signIn.app(svc);
          for (const k of cookies) c.header("Set-Cookie", k, { append: true });
          console.log(`sign-in: ${user} → ${TITLES[svc] ?? svc}${via(c)}`);
          return c.json({ ok: true });
        } catch (e) {
          console.error(`sign-in ${svc}: ${(e as Error).message}`);
          return c.json({ error: (e as Error).message }, 502);
        }
      })
  );
}

/**
 * Who Tailscale Serve says the visitor is, for the log. The request reached this handler through Loge's Caddy (checked
 * before), and Caddy lets the header through only on its listeners for Serve.
 */
function via(c: Context): string {
  const who = (c.req.header("tailscale-user-login") ?? "").replace(/[^\w.@+-]/g, "").slice(0, 100);
  return who ? `, over the tailnet as ${who}` : "";
}

/** The tailnet name Loge publishes on, and each published service's address there (none outside mode "tailscale"). */
export function tailnetOrigins(cfg: Config, store: Store): { name?: string; urls: Record<string, string> } {
  const owned = store.get<Owned>(OWNED_KEY);
  const urls = tailnetUrls(cfg, pluginHosts(cfg), owned);
  return { name: Object.keys(urls).length ? owned?.name : undefined, urls };
}

const TITLES: Record<string, string> = {
  jellyfin: "Jellyfin",
  seerr: "Seerr",
  sonarr: "Sonarr",
  radarr: "Radarr",
  prowlarr: "Prowlarr",
  bazarr: "Bazarr",
  player: "Loge player",
};

function page(svc: string): string {
  const t = TITLES[svc] ?? svc;
  return `<!doctype html>
<html lang="en" data-service="${svc}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Signing in to ${t}</title><script src="${SIGNIN_PREFIX}/signin.js" defer></script></head>
<body><p id="msg">Signing you in to ${t} through Loge…</p>
<noscript>This page needs JavaScript. You can also sign in to ${t} itself, with the login for apps that Loge's panel shows.</noscript>
</body></html>`;
}

/** Script: the browser's id and name for Jellyfin, where its own web app keeps them; a new browser gets a random id. */
export const JS_DEVICE = `  let deviceId = null;
  try { deviceId = localStorage.getItem("_deviceId2"); } catch {}
  if (!deviceId) deviceId = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");
  const ua = navigator.userAgent;
  const deviceName = /Edg\\//.test(ua) ? "Edge" : /Firefox\\//.test(ua) ? "Firefox" : /Chrome\\//.test(ua) ? "Chrome" : /Safari\\//.test(ua) ? "Safari" : "Web Browser";
`;

/** Script: write the session `j` (JellyfinSession) where Jellyfin's web app looks for it, then open the web app. */
export const JS_STORE_JELLYFIN = `    localStorage.setItem("_deviceId2", deviceId);
    let creds = null;
    try { creds = JSON.parse(localStorage.getItem("jellyfin_credentials") || "null"); } catch {}
    const servers = (creds && Array.isArray(creds.Servers) ? creds.Servers : []).filter((s) => s.Id !== j.serverId);
    servers.unshift({ ManualAddress: location.origin, manualAddressOnly: true, Id: j.serverId, Name: j.serverName, LastConnectionMode: 2, UserId: j.userId, AccessToken: j.accessToken, DateLastAccessed: Date.now() });
    localStorage.setItem("jellyfin_credentials", JSON.stringify(Object.assign({}, creds, { Servers: servers })));
    location.replace("/web/");
`;

/** The page's script: ask the panel for a session, store it where the service's own web app looks for it. */
const SCRIPT = `(async () => {
  const svc = document.documentElement.dataset.service;
  const say = (t) => { document.getElementById("msg").textContent = t; };
  const q = new URLSearchParams(location.search);
  const code = q.get("code") || undefined;
  // where to go afterwards: what the panel's link named, or where the app's own login page wanted to return to
  let path = q.get("path") || q.get("returnUrl") || "/";
  if (path[0] !== "/" || path[1] === "/" || /[\\\\\\s]/.test(path) || new URL(path, location.origin).origin !== location.origin || path.startsWith("/login") || path.startsWith("${SIGNIN_PREFIX}")) path = "/";
  if (code) history.replaceState(null, "", location.pathname);
  // the app's own login page: for when Loge cannot sign in there
  const own = svc === "jellyfin" || svc === "seerr" ? null : "/login?loge=0";
  const fail = (t) => {
    say(t);
    if (!own) return;
    const a = document.createElement("a");
    a.href = own;
    a.textContent = "Sign in there yourself";
    document.body.append(a);
  };
  // an app that sends the browser back to its login right after Loge signed it in would loop
  let last = 0;
  try { last = Number(sessionStorage.getItem("loge.signin") || 0); } catch {}
  if (own && !code && Date.now() - last < 15000) return fail("Loge signed you in, but the app asks for its login again.");
${JS_DEVICE}  let r, j = {};
  try {
    r = await fetch("${SIGNIN_PREFIX}/signin", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, deviceId, deviceName }) });
    j = await r.json().catch(() => ({}));
  } catch (e) { return say("Loge cannot be reached: " + e.message); }
  if (r.status === 401 && j.login) return location.replace(j.login);
  if (!r.ok) return fail("Sign-in failed: " + (j.error || r.status));
  try { sessionStorage.setItem("loge.signin", String(Date.now())); } catch {}
  if (svc === "jellyfin") {
${JS_STORE_JELLYFIN}  } else location.replace(path);
})();
`;

/** Authorise a Quick Connect code for the Jellyfin user with the Loge user's name. */
async function authorize(c: Ctx, user: string, code: string): Promise<void> {
  const J = c.url("jellyfin");
  const key = await jellyfinKey(c);
  const users = await json<{ Id: string; Name: string }[]>(`${J}/Users`, { headers: jfHeaders(key) });
  const u = users.find((x) => x.Name.toLowerCase() === user.toLowerCase());
  if (!u) throw new Error(`Jellyfin has no user "${user}"`);
  const r = await http(`${J}/QuickConnect/Authorize?code=${encodeURIComponent(code)}&userId=${u.Id}`, {
    method: "POST",
    headers: jfHeaders(key),
  });
  if (r.status !== 200) throw new Error(`Jellyfin Quick Connect: ${r.status} (is Quick Connect switched off?)`);
}

/** A Jellyfin session for the browser's own device, made through Quick Connect: no password is involved. */
export async function jellyfinSession(c: Ctx, user: string, device: Device): Promise<JellyfinSession> {
  const J = c.url("jellyfin");
  const info = await json<{ Id: string; ServerName: string; Version: string }>(`${J}/System/Info/Public`);
  // the session belongs to the browser's own device id, as if its web app had signed in
  const h = {
    Authorization: `MediaBrowser Client="Jellyfin Web", Device="${device.name}", DeviceId="${device.id}", Version="${info.Version}"`,
  };
  const qc = await json<{ Secret: string; Code: string }>(`${J}/QuickConnect/Initiate`, {
    method: "POST",
    headers: h,
  });
  await authorize(c, user, qc.Code);
  const res = await json<{ AccessToken: string; ServerId: string; User: { Id: string } }>(
    `${J}/Users/AuthenticateWithQuickConnect`,
    { headers: h, body: { Secret: qc.Secret } },
  );
  return { serverId: res.ServerId, serverName: info.ServerName, userId: res.User.Id, accessToken: res.AccessToken };
}

/**
 * A session for the player, made by Quick Connect and handed to its internal listener: the answer is the one-time code
 * for the browser (docs/player.md D4). `epoch` as in `SignIn`; null where no password is behind it.
 */
export async function playerCode(c: Ctx, user: string, epoch: number | null): Promise<{ code: string }> {
  const J = c.url("jellyfin");
  // a device of its own, so this session never ends one of the browser's or an app's
  const deviceId = randomBytes(18).toString("base64url");
  const h = {
    Authorization: `MediaBrowser Client="Loge", Device="Loge player", DeviceId="${deviceId}", Version="${versions.loge}"`,
  };
  const qc = await json<{ Secret: string; Code: string }>(`${J}/QuickConnect/Initiate`, {
    method: "POST",
    headers: h,
  });
  await authorize(c, user, qc.Code);
  const res = await json<{ AccessToken: string; User: { Id: string } }>(`${J}/Users/AuthenticateWithQuickConnect`, {
    headers: h,
    body: { Secret: qc.Secret },
  });
  const r = await http(`${playerInternal(c)}/internal/handoff`, {
    body: { token: res.AccessToken, userId: res.User.Id, deviceId, loge: epoch },
    headers: { Authorization: `Bearer ${c.secrets.get(PLAYER_TOKEN)}` },
    timeoutMs: 10_000,
  });
  if (r.status !== 200) throw new Error(`the player answered ${r.status}`);
  return HandoffCodeSchema.parse(JSON.parse(r.text));
}

/** Sign-ins against the real services: Quick Connect, authorised with Loge's Jellyfin API key, never a password. */
function realSignIn(d: Pick<SsoDeps, "dataDir" | "config">): SignIn {
  const ctx = async () => {
    const cfg = d.config();
    if (!cfg) throw new Error("Loge is not set up yet");
    return makeCtx(d.dataDir, cfg, (m) => console.log(m));
  };
  return {
    jellyfin: async (user, device) => jellyfinSession(await ctx(), user, device),
    async seerr(user) {
      const c = await ctx();
      const S = `${c.url("seerr")}/api/v1/auth/jellyfin/quickconnect`;
      const qc = await json<{ code: string; secret: string }>(`${S}/initiate`, { method: "POST", body: {} });
      await authorize(c, user, qc.code);
      const r = await http(`${S}/authenticate`, { body: { secret: qc.secret } });
      if (r.status !== 200) throw new Error(`Seerr Quick Connect: ${r.status} ${r.text.slice(0, 200)}`);
      const cookies = r.headers.getSetCookie();
      if (!cookies.length) throw new Error("Seerr answered without a session cookie");
      return cookies;
    },
    app: async (service) => appLogin(await ctx(), service),
    player: async (user, epoch) => playerCode(await ctx(), user, epoch),
  };
}

/**
 * Log in to Sonarr, Radarr, Prowlarr or Bazarr with the services' login, container to container, and return the cookies
 * the app sets. The browser never sees the password; it gets the app's own login cookie on the app's origin.
 */
export async function appLogin(c: Pick<Ctx, "url" | "config" | "secrets">, service: string): Promise<string[]> {
  const login = { username: c.config.admin.user, password: c.secrets.servicePassword() };
  const form = {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    raw: new URLSearchParams(service === "bazarr" ? login : { ...login, rememberMe: "on" }).toString(),
  };
  const title = TITLES[service] ?? service;
  const again = `${title} does not take the login for apps; run Apply, which sets it again`;
  if (service === "bazarr") {
    const r = await http(`${c.url("bazarr")}/api/system/account?action=login`, form);
    if (r.status === 401 || r.status === 404) throw new Error(again);
    if (r.status !== 204 && r.status !== 200) throw new Error(`Bazarr login: ${r.status}`);
    return cookiesOf(r.headers, title);
  }
  // Sonarr, Radarr, Prowlarr: the forms login answers with a redirect, back to the login page when it failed
  const r = await http(`${c.url(service)}/login`, form);
  if (r.status === 401 || /loginFailed=true/i.test(r.headers.get("location") ?? "")) throw new Error(again);
  if (r.status !== 302 && r.status !== 200) throw new Error(`${title} login: ${r.status}`);
  return cookiesOf(r.headers, title);
}

function cookiesOf(headers: Headers, title: string): string[] {
  const cookies = headers.getSetCookie();
  if (!cookies.length) throw new Error(`${title} answered without a login cookie`);
  return cookies;
}
