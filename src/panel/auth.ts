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
      // The LAN panel is plain http://host:8080, where a Secure cookie would be dropped. Behind Loge's Caddy the panel's
      // HSTS header keeps browsers on HTTPS after the first visit.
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
  const session = (headers: Headers) => auth.api.getSession({ headers });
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
      return res.headers;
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
  };
}

/** 12 characters without look-alikes, shown as XXXX-XXXX-XXXX. */
export function setupToken(): string {
  const s = randomString("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", 12);
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

const norm = (t: string) => t.toUpperCase().replace(/[^A-Z0-9]/g, "");
