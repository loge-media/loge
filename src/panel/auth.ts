// Panel auth through better-auth (sessions, password hashing, rate limits, origin checks) with SQLite in /data.
// Loge itself only adds the setup token, which exists until the first (admin) account does.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { username } from "better-auth/plugins/username";
import { LOGE_PASSWORD } from "../player/contracts.ts";
import { password as newPassword, randomString, type Store } from "../secrets.ts";
import { PASSWORD_EPOCH } from "../wire/player.ts";

/**
 * The panel's API wants the session cookie and this header (#26). A browser sends the cookie to every port of the host,
 * so any other web service there (or a service behind a port Loge does not front) gets it and could replay it. The
 * header carries a second value that is handed out only in the answer to a sign-in (or to creating the admin), which
 * only a page on the panel's own origin can read; the panel's page keeps it in its origin's localStorage.
 */
export const API_TOKEN_HEADER = "x-loge-token";

/** Header the panel sets from the socket (or Caddy's X-Forwarded-For); better-auth keys its rate limits on it. */
export const CLIENT_IP_HEADER = "x-loge-client-ip";

/**
 * On HTTPS the session cookie is `Secure` and has a name of its own. better-auth knows one name only, so its cookies are
 * renamed on the way in and out (`cookiesIn`, `cookiesOut`).
 * - The browser itself says that it is on HTTPS: in the Origin of a sign-in, and later by sending this cookie at all. A
 *   proxy's header would be a second-hand answer, and a wrong one would lock the user out over plain http.
 * - The own name: the same host may also be open over plain http (its LAN port), where a browser neither sends a Secure
 *   cookie nor lets it be replaced. With one name nobody could sign in there any more.
 * - It still starts with "better-auth.", which Loge's Caddy keeps from the services (src/access.ts).
 */
const SECURE_MARK = "https_";
/**
 * The *arr apps are on plain http ports of the same host, where the Secure cookie does not arrive. This one goes along
 * with it and opens those apps only (Caddy's session check), never the panel or another service.
 */
const APPS_COOKIE = "apps_pass";

function makeAuth(dataDir: string, secret: string, cookiePrefix?: string) {
  return betterAuth({
    appName: "Loge",
    basePath: "/api/auth",
    // Reached by LAN address or by its domain behind Loge's Caddy; the request decides (X-Forwarded-Proto → Secure cookie).
    baseURL: { allowedHosts: ["*"], protocol: "auto" },
    secret,
    database: new DatabaseSync(join(dataDir, "panel.db")),
    emailAndPassword: { enabled: true, minPasswordLength: LOGE_PASSWORD.min, maxPasswordLength: LOGE_PASSWORD.max },
    plugins: [username({ minUsernameLength: 2, maxUsernameLength: 32 })],
    session: { expiresIn: 30 * 86400, updateAge: 86400 },
    // The panel is reached by LAN address or by its domain; either way only its own origin is trusted.
    trustedOrigins: (req?: Request) => {
      const host = req?.headers.get("host");
      const proto = req?.headers.get("x-forwarded-proto") === "https" ? "https" : "http";
      return host ? [`${proto}://${host}`] : [];
    },
    rateLimit: {
      enabled: true,
      window: 60,
      max: 100,
      customRules: { "/sign-in/username": { window: 300, max: 10 } },
    },
    advanced: {
      ...(cookiePrefix ? { cookiePrefix } : {}),
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
      trustedProxyHeaders: true,
      // The LAN panel is plain http://host:8080, where a Secure cookie would be dropped; for HTTPS see SECURE_MARK
      useSecureCookies: false,
      // the tables are created right after start (runMigrations); no warning about them before that
      database: { validateSchema: false },
    },
    telemetry: { enabled: false },
  });
}

export type PanelAuth = Awaited<ReturnType<typeof createAuth>>;

/** `cookiePrefix`: for two panels on one host name, whose cookies would replace each other (Loge Desktop). */
export async function createAuth(dataDir: string, store: Store, cookiePrefix?: string) {
  const secret = store.secret("panel.secret", () => randomBytes(32).toString("base64url"));
  const auth = makeAuth(dataDir, secret, cookiePrefix);
  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();
  const db = auth.options.database as DatabaseSync;
  // the accounts and sessions: readable by root only, like the secrets next to it (it was created 0644)
  try {
    chmodSync(join(dataDir, "panel.db"), 0o600);
  } catch {}
  const count = () => (db.prepare("SELECT count(*) AS n FROM user").get() as { n: number }).n;
  let token = count() ? undefined : setupToken();

  /** The second value for a session: derived from its token, so nothing is stored and it ends with the session. */
  const apiToken = (sessionToken: string) =>
    createHmac("sha256", secret).update(`loge api token\n${sessionToken}`).digest("base64url");

  const prefix = `${cookiePrefix ?? "better-auth"}.`;
  const secureName = `${prefix}${SECURE_MARK}`;
  const cookieList = (headers: Headers) => (headers.get("cookie") ?? "").split(/;\s*/).filter(Boolean);
  const isSecure = (cookie: string) => cookie.startsWith(secureName);
  /** The browser says it is on plain http: a cookie with the Secure name is then none of Loge's (any service can set one). */
  const onHttp = (headers: Headers) => !!headers.get("origin")?.startsWith("http://");
  const withCookies = (headers: Headers, list: string[]) => {
    const out = new Headers(headers);
    out.set("cookie", list.join("; "));
    return out;
  };
  const isPlainSession = (cookie: string) => cookie.startsWith(`${prefix}session_token=`);
  const withPlain = (headers: Headers) =>
    withCookies(
      headers,
      cookieList(headers).filter((c) => !isSecure(c)),
    );
  /** The request as better-auth reads it: the Secure cookies under their usual names, in place of plain ones. */
  const cookiesIn = (headers: Headers): Headers => {
    const list = cookieList(headers);
    if (!list.some(isSecure)) return headers;
    if (onHttp(headers)) return withPlain(headers);
    const kept = list.filter((c) => !c.startsWith(prefix) || isSecure(c));
    return withCookies(
      headers,
      kept.map((c) => (isSecure(c) ? prefix + c.slice(secureName.length) : c)),
    );
  };
  /** The answer's cookies: Secure when the request shows that the browser is on HTTPS. */
  const cookiesOut = (request: Headers, set: string[], signOut = false): string[] => {
    const had = cookieList(request);
    const secure = had.some(isSecure);
    if (onHttp(request)) {
      // one that is not Secure goes, so it cannot stand in the way of this session; a browser keeps a real one
      const strange = had.filter(isSecure).map((c) => `${c.slice(0, c.indexOf("="))}=; Max-Age=0; Path=/`);
      return [...set, ...strange];
    }
    if (!secure && !request.get("origin")?.startsWith("https://")) return set;
    return set.flatMap((c) => {
      if (!c.startsWith(prefix)) return [c];
      const [pair = "", ...rest] = c.split("; ");
      const attributes = rest.filter((a) => a.toLowerCase() !== "secure");
      const name = pair.slice(prefix.length, pair.indexOf("="));
      const value = pair.slice(pair.indexOf("=") + 1);
      const gone = [`${prefix}${name}=`, "Max-Age=0", ...attributes.filter((a) => !/^(max-age|expires)=/i.test(a))];
      const out = [[`${secureName}${name}=${value}`, ...attributes, "Secure"].join("; ")];
      // a plain one from before is replaced, and signing out takes both along; a session of its own over http stays
      if (signOut || (!secure && had.some((x) => x.startsWith(`${prefix}${name}=`)))) out.push(gone.join("; "));
      if (name === "session_token") {
        const pass = value && appsPass(decodeURIComponent(value).split(".")[0] ?? "");
        if (pass || !value) out.push([`${prefix}${APPS_COOKIE}=${pass}`, ...attributes].join("; "));
      }
      return out;
    });
  };
  const passOf = (id: string, sessionToken: string) =>
    `${id}.${createHmac("sha256", secret).update(`loge apps pass\n${sessionToken}`).digest("base64url")}`;
  const appsPass = (sessionToken: string) => {
    const s = db.prepare("SELECT id FROM session WHERE token = ?").get(sessionToken) as { id: string } | undefined;
    return s ? passOf(s.id, sessionToken) : "";
  };
  const session = (headers: Headers) => auth.api.getSession({ headers: cookiesIn(headers) });
  /** Whose pass for the *arr apps came along; it ends with the session it was made for. */
  const appsUser = async (headers: Headers) => {
    const name = `${prefix}${APPS_COOKIE}=`;
    const got = cookieList(headers)
      .find((c) => c.startsWith(name))
      ?.slice(name.length);
    if (!got) return null;
    const row = db.prepare("SELECT token FROM session WHERE id = ?").get(got.split(".")[0] ?? "") as
      | { token: string }
      | undefined;
    if (!row) return null;
    const want = Buffer.from(passOf(got.split(".")[0] ?? "", row.token));
    const have = Buffer.from(got);
    if (have.length !== want.length || !timingSafeEqual(have, want)) return null;
    const s = await (await auth.$context).internalAdapter.findSession(row.token);
    return s && new Date(s.session.expiresAt).getTime() > Date.now() ? s : null;
  };
  const epoch = () => store.get<number>(PASSWORD_EPOCH) ?? 0;
  const passwordChanged = () => store.set(PASSWORD_EPOCH, epoch() + 1);
  const account = () =>
    db.prepare("SELECT id, name, username FROM user ORDER BY createdAt LIMIT 1").get() as
      | { id: string; name: string; username?: string | null }
      | undefined;
  const sameName = (user: string, typed: string) => user.toLowerCase() === typed.trim().toLowerCase();
  /** The API token for the session an answer to `request` has just set (sign-in, creating the admin). */
  const apiTokenFor = async (request: Headers, setCookies: string[]): Promise<string | undefined> => {
    const cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
    if (!cookie) return undefined;
    // the request's own headers (better-auth reads the host from them), with the new cookie in place of the old ones
    const headers = new Headers(request);
    headers.set("cookie", cookie);
    const s = await session(headers).catch(() => null);
    return s ? apiToken(s.session.token) : undefined;
  };

  return {
    auth,
    secret,
    /** better-auth's own endpoints, with the cookies as `cookiesIn` and `cookiesOut` have them. */
    async handle(request: Request): Promise<Response> {
      const res = await auth.handler(new Request(request, { headers: cookiesIn(request.headers) }));
      const set = res.headers.getSetCookie();
      const signOut = new URL(request.url).pathname === "/api/auth/sign-out" && res.ok;
      // signing out on HTTPS ends the session over plain http too, not only its cookie
      const list = cookieList(request.headers);
      if (signOut && !onHttp(request.headers) && list.some(isSecure) && list.some(isPlainSession))
        await auth.api.signOut({ headers: withPlain(request.headers) });
      if (!set.length) return res;
      const out = new Response(res.body, res);
      out.headers.delete("set-cookie");
      for (const c of cookiesOut(request.headers, set, signOut)) out.headers.append("set-cookie", c);
      return out;
    },
    apiTokenFor,
    /** The signed-in user of an API request: the session cookie and the matching API token header, or nothing. */
    async apiUser(headers: Headers): Promise<string | undefined> {
      const s = await session(headers);
      if (!s) return undefined;
      const want = Buffer.from(apiToken(s.session.token));
      const got = Buffer.from(headers.get(API_TOKEN_HEADER) ?? "");
      if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
      return (s.user as { username?: string }).username ?? s.user.name;
    },
    hasAdmin: () => count() > 0,
    /** The one-time token from `docker logs`; undefined once the admin exists. */
    token: () => token,
    checkToken(t: string): boolean {
      if (!token || count() > 0) return false;
      const a = Buffer.from(norm(t));
      const b = Buffer.from(norm(token));
      return a.length === b.length && timingSafeEqual(a, b);
    },
    /** Create the admin (HTTP sign-up is closed); returns the Set-Cookie headers of its first session. */
    async createAdmin(user: string, password: string, headers: Headers): Promise<Headers> {
      if (count() > 0) throw new Error("the admin exists already");
      const res = await auth.api.signUpEmail({
        body: { email: `${user.toLowerCase()}@loge.invalid`, password, name: user, username: user },
        headers,
        returnHeaders: true,
      });
      token = undefined;
      const out = new Headers(res.headers);
      out.delete("set-cookie");
      for (const c of cookiesOut(headers, res.headers.getSetCookie())) out.append("set-cookie", c);
      return out;
    },
    /**
     * `loge password`: a new password for the admin, for when the old one is forgotten (it exists only as a hash, so
     * nothing can show it). Every session ends. Whoever can run this has the Docker socket and the data volume, which
     * is more than the panel gives.
     */
    async resetPassword(): Promise<{ user: string; password: string } | undefined> {
      const u = account();
      if (!u) return undefined;
      const password = newPassword(20);
      const ctx = await auth.$context;
      await ctx.internalAdapter.updatePassword(u.id, await ctx.password.hash(password));
      db.prepare("DELETE FROM session WHERE userId = ?").run(u.id);
      passwordChanged();
      return { user: u.username ?? u.name, password };
    },
    /** Whether `password` is the signed-in user's own (asked again before something as sensitive as a backup). */
    async checkPassword(headers: Headers, password: string): Promise<boolean> {
      const s = await session(headers);
      if (!s) return false;
      const ctx = await auth.$context;
      const hash = (await ctx.internalAdapter.findAccounts(s.user.id)).find(
        (a) => a.providerId === "credential",
      )?.password;
      return !!hash && (await ctx.password.verify({ hash, password }));
    },
    /** To be called after a change through better-auth's own endpoint (server.ts). */
    passwordChanged,
    /** How often the password was changed. To be read before a login or session is checked, never after. */
    epoch,
    isUser(name: string): boolean {
      const u = account();
      return !!u && sameName(u.username ?? u.name, name);
    },
    /**
     * The Loge user behind a name and password typed into the player, or nothing. There is one account, and its hash is
     * worked through for any name, so the time it takes does not tell whether the name was right.
     */
    async checkLogin(name: string, password: string): Promise<string | undefined> {
      const u = account();
      if (!u) return undefined;
      const ctx = await auth.$context;
      const hash = (await ctx.internalAdapter.findAccounts(u.id)).find((a) => a.providerId === "credential")?.password;
      const user = u.username ?? u.name;
      const right = !!hash && (await ctx.password.verify({ hash, password }));
      return right && sameName(user, name) ? user : undefined;
    },
    /** The session of the cookie alone: for Caddy's check and the "Open" links, never for the panel's API. */
    session,
    /** For Caddy's check in front of the *arr apps, and to sign in to one of them: nothing else takes the pass. */
    appsSession: async (headers: Headers) => (await session(headers)) ?? (await appsUser(headers)),
  };
}

/** 12 characters without look-alikes, shown as XXXX-XXXX-XXXX. */
export function setupToken(): string {
  const s = randomString("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", 12);
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

const norm = (t: string) => t.toUpperCase().replace(/[^A-Z0-9]/g, "");
