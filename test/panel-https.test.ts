// The panel's session cookie on HTTPS and on plain http, on one host name: signing in on one way must never lock the
// other out, and the *arr apps on their plain http ports stay open for whoever signed in on HTTPS.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import type { Docker } from "../src/docker.ts";
import { createApp } from "../src/panel/server.ts";
import type { SignIn } from "../src/panel/sso.ts";

const HOST = "box.example.org";
const PASSWORD = "correct horse battery";
const fakeDocker = { inspect: async () => undefined, info: async () => ({}) } as unknown as Docker;

type Ask = (path: string, init: RequestInit) => Response | Promise<Response>;

/** One host's cookies as a browser keeps them (RFC 6265bis): Secure ones are for HTTPS, and http cannot replace them. */
class Browser {
  readonly jar = new Map<string, { value: string; secure: boolean }>();
  readonly #request: Ask;
  constructor(request: Ask) {
    this.#request = request;
  }
  cookie(https: boolean): string {
    return [...this.jar]
      .filter(([, c]) => https || !c.secure)
      .map(([n, c]) => `${n}=${c.value}`)
      .join("; ");
  }
  async send(origin: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const https = origin.startsWith("https:");
    const res = await this.#request(path, {
      method: body ? "POST" : "GET",
      headers: {
        Host: new URL(origin).host,
        Cookie: this.cookie(https),
        // Caddy or the user's own proxy in front
        ...(https ? { "X-Forwarded-Proto": "https" } : {}),
        // a browser sends it with every POST, and not with a plain GET
        ...(body ? { Origin: origin, "Content-Type": "application/json" } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair = "", ...attributes] = c.split("; ");
      const name = pair.slice(0, pair.indexOf("="));
      const value = pair.slice(pair.indexOf("=") + 1);
      const secure = attributes.some((a) => a.toLowerCase() === "secure");
      if (!https && (secure || this.jar.get(name)?.secure)) continue;
      if (!value || attributes.some((a) => /^max-age=0$/i.test(a))) this.jar.delete(name);
      else this.jar.set(name, { value, secure });
    }
    return res;
  }
}

const HTTPS = `https://${HOST}`;
const HTTP = `http://${HOST}:8080`;
const ARR = { "X-Forwarded-Host": `${HOST}:8989`, "X-Forwarded-Uri": "/", "X-Forwarded-Method": "GET" };

describe("the panel's session cookie", () => {
  let made: Awaited<ReturnType<typeof createApp>>;
  let b: Browser;
  const signIn = async (origin: string) => {
    const r = await b.send(origin, "/api/auth/sign-in/username", { username: "admin", password: PASSWORD });
    expect(r.status).toBe(200);
    return r.headers.get("x-loge-token") ?? "";
  };
  const user = async (origin: string, token: string) =>
    ((await (await b.send(origin, "/api/state", undefined, { "X-Loge-Token": token })).json()) as { user: unknown })
      .user;
  const arr = async () =>
    (await b.send(`http://${HOST}:8989`, "/api/sso/verify?service=sonarr", undefined, ARR)).status;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-https-"));
    writeFileSync(
      join(dir, "loge.yaml"),
      stringify({
        version: 1,
        storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
        mode: "download",
        plugins: ["core", "downloads", "requests"],
        access: { mode: "domain", domain: "example.org", email: "a@example.org" },
      }),
    );
    const signInTo = { app: async () => ["SonarrAuth=x; Path=/"], seerr: async () => ["s=x; Path=/"] };
    made = await createApp(dir, fakeDocker, {
      fromCaddy: async () => true,
      panelPort: async () => 8080,
      signIn: signInTo as unknown as SignIn,
    });
    await made.auth.createAdmin("admin", PASSWORD, new Headers({ Host: HOST }));
  });
  let n = 0;
  beforeEach(() => {
    // sign-ins are limited per address, so each test comes from another one
    const incoming = { socket: { remoteAddress: `192.168.1.${++n}`, remotePort: 1, remoteFamily: "IPv4" } };
    b = new Browser((path, init) => made.app.request(path, init, { incoming }));
  });

  it("is Secure on HTTPS and never leaves over plain http", async () => {
    const token = await signIn(HTTPS);
    expect(await user(HTTPS, token)).toBe("admin");
    expect(b.jar.get("better-auth.https_session_token")?.secure).toBe(true);
    expect([...b.jar.keys()].sort()).toEqual(["better-auth.apps_pass", "better-auth.https_session_token"]);
    expect(b.cookie(false)).toMatch(/^better-auth\.apps_pass=[^;]+$/);
    expect(await user(HTTP, token)).toBeNull();
  });

  it("stays as it was on plain http, whatever a proxy claims", async () => {
    const r = await b.send(
      HTTP,
      "/api/auth/sign-in/username",
      { username: "admin", password: PASSWORD },
      { "X-Forwarded-Proto": "http" },
    );
    expect(r.headers.getSetCookie().join()).not.toMatch(/secure|https_|apps_pass/i);
    expect(await user(HTTP, r.headers.get("x-loge-token") ?? "")).toBe("admin");
  });

  it("lets both ways in on one host name, in any order", async () => {
    const https = await signIn(HTTPS);
    const http = await signIn(HTTP);
    expect(await user(HTTP, http)).toBe("admin");
    expect(await user(HTTPS, https)).toBe("admin");
    // and once more over HTTPS, then over http again
    const again = await signIn(HTTPS);
    expect(await user(HTTPS, again)).toBe("admin");
    expect(await user(HTTP, await signIn(HTTP))).toBe("admin");
  });

  it("keeps a session from before, and replaces its cookie at the next sign-in", async () => {
    // as an older release set it: a plain cookie, also on HTTPS
    const old = await signIn(HTTP);
    expect(await user(HTTPS, old)).toBe("admin");
    await signIn(HTTPS);
    expect(b.jar.has("better-auth.session_token")).toBe(false);
  });

  it("opens the *arr apps on plain http for whoever signed in on HTTPS, and nothing else", async () => {
    expect(await arr()).toBe(401);
    await signIn(HTTPS);
    expect(await arr()).toBe(200);
    const page = (service: string, port: number) =>
      b.send(`http://${HOST}:${port}`, "/.loge/signin", {}, { "X-Loge-Service": service });
    expect((await page("sonarr", 8989)).status).toBe(200);
    // Seerr has a session of a person in it
    expect((await page("seerr", 5055)).status).toBe(401);
    // the panel's links ask for the real session
    expect((await b.send(HTTP, "/api/open/sonarr")).headers.get("location")).toMatch(/^\/login\?/);
    // a made-up or changed pass opens nothing
    const pass = b.jar.get("better-auth.apps_pass")?.value ?? "";
    for (const value of ["x", "x.y", `${pass}x`, `${pass.split(".")[0]}.${"A".repeat(43)}`]) {
      b.jar.set("better-auth.apps_pass", { value, secure: false });
      expect(await arr(), value).toBe(401);
    }
    b.jar.set("better-auth.apps_pass", { value: pass, secure: false });
    expect(await arr()).toBe(200);
  });

  it("signs in over plain http although another service set a cookie with the Secure name", async () => {
    b.jar.set("better-auth.https_session_token", { value: "made-up", secure: false });
    const token = await signIn(HTTP);
    expect(await user(HTTP, token)).toBe("admin");
    expect(b.jar.has("better-auth.https_session_token")).toBe(false);
  });

  it("keeps the session over http when the one on HTTPS has ended", async () => {
    const https = await signIn(HTTPS);
    const secure = b.jar.get("better-auth.https_session_token");
    await b.send(HTTPS, "/api/auth/sign-out", {});
    const http = await signIn(HTTP);
    if (secure) b.jar.set("better-auth.https_session_token", secure);
    expect(await user(HTTPS, https)).toBeNull();
    await b.send(HTTPS, "/api/auth/get-session");
    expect(b.jar.has("better-auth.https_session_token")).toBe(false);
    expect(await user(HTTP, http)).toBe("admin");
  });

  it("ends the session over http too when signing out on HTTPS", async () => {
    await signIn(HTTPS);
    const http = await signIn(HTTP);
    const plain = b.jar.get("better-auth.session_token");
    expect((await b.send(HTTPS, "/api/auth/sign-out", {})).status).toBe(200);
    expect([...b.jar.keys()]).toEqual([]);
    if (plain) b.jar.set("better-auth.session_token", plain);
    expect(await user(HTTP, http)).toBeNull();
  });

  it("changes the password over HTTPS: a new Secure cookie, and the old pass opens nothing", async () => {
    const token = await signIn(HTTPS);
    const pass = b.jar.get("better-auth.apps_pass");
    const change = (currentPassword: string, newPassword: string, t: string) =>
      b.send(
        HTTPS,
        "/api/auth/change-password",
        { currentPassword, newPassword, revokeOtherSessions: true },
        { "X-Loge-Token": t },
      );
    const r = await change(PASSWORD, `${PASSWORD} 2`, token);
    expect(r.status).toBe(200);
    const next = r.headers.get("x-loge-token") ?? "";
    expect(await user(HTTPS, next)).toBe("admin");
    expect([...b.jar.keys()].sort()).toEqual(["better-auth.apps_pass", "better-auth.https_session_token"]);
    expect(await arr()).toBe(200);
    if (pass) b.jar.set("better-auth.apps_pass", pass);
    expect(await arr()).toBe(401);
    expect((await change(`${PASSWORD} 2`, PASSWORD, next)).status).toBe(200);
  });

  it("ends everything with the sign-out", async () => {
    const token = await signIn(HTTPS);
    const pass = b.jar.get("better-auth.apps_pass");
    expect((await b.send(HTTPS, "/api/auth/sign-out", {})).status).toBe(200);
    expect([...b.jar.keys()]).toEqual([]);
    expect(await user(HTTPS, token)).toBeNull();
    if (pass) b.jar.set("better-auth.apps_pass", pass);
    expect(await arr()).toBe(401);
  });
});
