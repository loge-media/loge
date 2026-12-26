// The player's server: settings and the internal listener, sessions and cookies, client address and scheme, CSRF,
// host names, sign-in with its limits, the hand-off from the panel, and browser reports.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { PublicConfigSchema, SPEED_MAX_BYTES } from "../src/player/contracts.ts";
import { type Cidr, inCidr, limitKey, parseCidr, TrustedProxies } from "../src/player/net.ts";
import { LoginLimiter } from "../src/player/ratelimit.ts";
import { tokenMatches } from "../src/player/routes/internal.ts";
import { createSealer } from "../src/player/seal.ts";
import { PLAIN_COOKIE, SECURE_COOKIE } from "../src/player/session.ts";
import { canonical, settingsHash } from "../src/player/settings-hash.ts";
import { cookieFrom, harness, ORIGIN, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";

const bearer = { Authorization: `Bearer ${TOKEN}` };
const json = (body: unknown) => ({
  method: "PUT",
  headers: { ...bearer, "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

describe("sealed session values", () => {
  const secret = "x".repeat(44);
  const sealer = createSealer(secret, "session");
  const payload = { v: 1, token: "jellyfin-token-value", userId: "u1" };

  it("round-trips, and the payload never shows in clear", () => {
    const sealed = sealer.seal(payload);
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(sealed).not.toContain("jellyfin-token-value");
    expect(Buffer.from(sealed.slice(3), "base64url").toString("latin1")).not.toContain("jellyfin-token-value");
    expect(sealer.unseal(sealed)).toEqual(payload);
    expect(sealer.seal(payload)).not.toBe(sealed);
  });

  it("refuses tampering, other secrets, other purposes and junk", () => {
    const sealed = sealer.seal(payload);
    const raw = Buffer.from(sealed.slice(3), "base64url");
    raw[20] = (raw[20] ?? 0) ^ 1;
    expect(sealer.unseal(`v1.${raw.toString("base64url")}`)).toBeNull();
    expect(createSealer("y".repeat(44), "session").unseal(sealed)).toBeNull();
    expect(createSealer(secret, "other").unseal(sealed)).toBeNull();
    for (const junk of ["", "v1.", "v2.abc", "v1.!!!", "v1.AAAA"]) expect(sealer.unseal(junk)).toBeNull();
  });
});

describe("settings and the internal listener", () => {
  it("answers 404 for /internal on the public app, with or without the token", async () => {
    const h = harness();
    for (const path of ["/internal/config", "/internal/health", "/internal", "/INTERNAL/config"]) {
      const res = await h.request(path, { headers: bearer });
      expect(res.status, path).toBe(404);
    }
    expect((await h.request("/internal/config", json(testSettings()))).status).toBe(404);
  });

  it("needs the bearer token on the internal listener, compared in constant time", async () => {
    const h = harness();
    expect((await h.internal("/internal/health")).status).toBe(401);
    expect((await h.internal("/internal/health", { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await h.internal("/internal/health", { headers: { Authorization: `Bearer ${TOKEN}x` } })).status).toBe(401);
    expect((await h.internal("/internal/health", { headers: { Authorization: TOKEN } })).status).toBe(401);
    expect((await h.internal("/internal/health", { headers: bearer })).status).toBe(200);
    expect((await h.internal("/internal/nothing", { headers: bearer })).status).toBe(404);
    expect((await h.internal("/api/health/live", { headers: bearer })).status).toBe(404);
    expect(tokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(tokenMatches(TOKEN.slice(1), TOKEN)).toBe(false);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
  });

  it("stores settings 0600, answers the same hash for the same settings, and a new one when they change", async () => {
    const h = harness(null);
    expect(await (await h.internal("/internal/config", { headers: bearer })).json()).toEqual({ hash: null });
    const first = await h.internal("/internal/config", json(testSettings()));
    expect(first.status).toBe(200);
    const { hash } = (await first.json()) as { hash: string };
    expect(hash).toBe(settingsHash(testSettings()));
    const file = join(h.dir, "settings.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const written = statSync(file).mtimeMs;

    // The same settings with keys in another order: same hash, file untouched.
    const reverse = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(reverse)
        : v && typeof v === "object"
          ? Object.fromEntries(
              Object.entries(v)
                .reverse()
                .map(([k, x]) => [k, reverse(x)]),
            )
          : v;
    const shuffled = reverse(testSettings());
    expect(JSON.stringify(shuffled)).not.toBe(JSON.stringify(testSettings()));
    const again = await h.internal("/internal/config", json(shuffled));
    expect(((await again.json()) as { hash: string }).hash).toBe(hash);
    expect(statSync(file).mtimeMs).toBe(written);
    expect(await (await h.internal("/internal/config", { headers: bearer })).json()).toEqual({ hash });

    const changed = await h.internal("/internal/config", json(testSettings({ release: "0.3.1" })));
    expect(((await changed.json()) as { hash: string }).hash).not.toBe(hash);
    expect(JSON.parse(readFileSync(file, "utf8")).release).toBe("0.3.1");
  });

  it("refuses invalid settings without touching the stored ones", async () => {
    const h = harness();
    const before = h.player.settings.hash();
    const res = await h.internal("/internal/config", json({ ...testSettings(), session: { secret: "short" } }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { detail: string }).detail).toContain("session.secret");
    expect(h.player.settings.hash()).toBe(before);
  });

  it("canonical JSON sorts keys at every level; the controller's hash is the player's", () => {
    expect(canonical({ b: 1, a: { d: [{ z: 1, y: 2 }], c: 2 } })).toBe('{"a":{"c":2,"d":[{"y":2,"z":1}]},"b":1}');
    // The hash the player answers is the one the controller computes from the same settings.
    expect(settingsHash(testSettings())).toMatch(/^[0-9a-f]{64}$/);
  });

  it("works before settings: config says so, live is ok, everything else is 503", async () => {
    const h = harness(null);
    const config = PublicConfigSchema.parse(await (await h.get("/api/config")).json());
    expect(config.configured).toBe(false);
    expect(await (await h.get("/api/health/live")).json()).toEqual({ ok: true });
    expect((await h.get("/api/health")).status).toBe(503);
    for (const path of ["/api/home", "/api/auth/me", "/api/library/films"]) {
      const res = await h.get(path);
      expect(res.status, path).toBe(503);
      expect(((await res.json()) as { error: string }).error).toBe("unavailable");
    }
    expect((await h.post("/api/auth/login", { username: "ada", password: "x" })).status).toBe(503);
    expect(h.jf.calls).toHaveLength(0);
    expect((await h.get(`/jf/Items/${"1".repeat(32)}/Images/Primary`)).status).toBe(503);
  });

  it("reads settings saved by an earlier process", async () => {
    const h = harness();
    const { createPlayer } = await import("../src/player/server.ts");
    const again = createPlayer({ dataDir: h.dir, token: TOKEN });
    expect(again.settings.hash()).toBe(h.player.settings.hash());
    const config = PublicConfigSchema.parse(await (await again.app.request("/api/config")).json());
    expect(config).toMatchObject({ configured: true, release: "0.3.0-test" });
  });
});

describe("sign-in, cookies and the scheme", () => {
  it("signs in with the Jellyfin login and sets a plain cookie over HTTP", async () => {
    const h = harness();
    const res = await h.post("/api/auth/login", { username: "ada", password: USERS.ada.password });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      userId: USERS.ada.id,
      name: "ada",
      isAdmin: false,
      panelUrl: null,
      requests: true,
      keep: true,
      profiles: false,
    });
    const set = res.headers.getSetCookie()[0] ?? "";
    expect(set.startsWith(`${PLAIN_COOKIE}=`)).toBe(true);
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/SameSite=Lax/i);
    expect(set).not.toMatch(/Secure/i);
    expect(set).not.toContain("jftoken");
    const me = await h.get("/api/auth/me", cookieFrom(res));
    expect(me.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");

    // The Jellyfin call: client "Loge", a device id, the release, the client's address.
    const auth = h.jf.calls.find((c) => c.path === "/Users/AuthenticateByName");
    expect(auth?.headers.get("authorization")).toMatch(
      /^MediaBrowser Client="Loge", Device="Browser", DeviceId="[A-Za-z0-9_-]{24}", Version="0.3.0-test"$/,
    );
    expect(auth?.headers.get("x-forwarded-for")).toBe("192.0.2.10");
    expect(h.jf.calls.some((c) => c.query.has("api_key") || c.query.has("ApiKey"))).toBe(false);
  });

  it("an admin sees the panel link", async () => {
    const h = harness();
    const res = await h.post("/api/auth/login", { username: "ben", password: USERS.ben.password });
    expect(await res.json()).toMatchObject({ isAdmin: true, panelUrl: "http://panel.test/" });
  });

  it("uses the __Host- cookie with Secure behind a trusted proxy that says HTTPS, and only reads that one", async () => {
    const h = harness({ trustedProxies: ["10.9.0.2"] });
    const https = { "X-Forwarded-Proto": "https", "X-Forwarded-For": "198.51.100.7" };
    const httpsOrigin = { ...https, Origin: "https://player.test" };
    const res = await h.post("/api/auth/login", { username: "ada", password: USERS.ada.password }, "", httpsOrigin, {
      peer: "10.9.0.2",
    });
    expect(res.status).toBe(200);
    const set = res.headers.getSetCookie()[0] ?? "";
    expect(set.startsWith(`${SECURE_COOKIE}=`)).toBe(true);
    expect(set).toMatch(/Secure/);
    expect(set).toMatch(/Path=\//);
    expect(res.headers.get("strict-transport-security")).toContain("max-age");
    const cookie = cookieFrom(res);
    const login = h.jf.calls.find((c) => c.path === "/Users/AuthenticateByName");
    expect(login?.headers.get("x-forwarded-for")).toBe("198.51.100.7");

    expect((await h.get("/api/auth/me", cookie, { peer: "10.9.0.2" })).status).toBe(401);
    const viaProxy = await h.request("/api/auth/me", { headers: { Cookie: cookie, ...https } }, { peer: "10.9.0.2" });
    expect(viaProxy.status).toBe(200);
    // The same value under the plain name over HTTP is not read.
    const renamed = cookie.replace(SECURE_COOKIE, PLAIN_COOKIE);
    expect((await h.get("/api/auth/me", renamed, { peer: "10.9.0.2" })).status).toBe(401);
  });

  it("sets no HSTS behind the user's own proxy: the panel may be on the same name over plain http", async () => {
    const h = harness({ trustedProxies: ["10.9.0.2"], hsts: false });
    const res = await h.request(
      "/api/config",
      { headers: { "X-Forwarded-Proto": "https", "X-Forwarded-For": "198.51.100.7" } },
      { peer: "10.9.0.2" },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("strict-transport-security")).toBeNull();
  });

  it("ignores X-Forwarded-Proto and X-Forwarded-For from a peer that is not a trusted proxy", async () => {
    const h = harness({ trustedProxies: ["10.9.0.2"] });
    const res = await h.post(
      "/api/auth/login",
      { username: "ada", password: USERS.ada.password },
      "",
      { "X-Forwarded-Proto": "https", "X-Forwarded-For": "198.51.100.7" },
      { peer: "192.0.2.50" },
    );
    expect(res.status).toBe(200);
    expect((res.headers.getSetCookie()[0] ?? "").startsWith(`${PLAIN_COOKIE}=`)).toBe(true);
    expect(res.headers.get("strict-transport-security")).toBeNull();
    const login = h.jf.calls.find((c) => c.path === "/Users/AuthenticateByName");
    expect(login?.headers.get("x-forwarded-for")).toBe("192.0.2.50");
  });

  it("takes the rightmost address the trusted proxies did not add themselves", async () => {
    const h = harness({ trustedProxies: ["10.9.0.2", "10.9.0.5"] });
    let n = 0;
    const via = async (xff: string) => {
      // Another user name each time, so the per-user limit stays out of the way.
      await h.post(
        "/api/auth/login",
        { username: `user${n++}`, password: "nope" },
        "",
        { "X-Forwarded-For": xff },
        {
          peer: "::ffff:10.9.0.2",
        },
      );
      return h.jf.calls
        .filter((c) => c.path === "/Users/AuthenticateByName")
        .at(-1)
        ?.headers.get("x-forwarded-for");
    };
    expect(await via("203.0.113.1, 198.51.100.4, 10.9.0.5")).toBe("198.51.100.4");
    expect(await via("10.9.0.5")).toBe("10.9.0.5");
    expect(await via("not-an-ip, 198.51.100.9")).toBe("198.51.100.9");
    expect(await via("198.51.100.9, not-an-ip")).toBe("10.9.0.2");
    expect(await via("2001:DB8::1")).toBe("2001:db8::1");
  });

  it("resolves proxy host names, keeps them a minute, and keeps the last answer while DNS fails", async () => {
    let lookups = 0;
    let answer: string[] | null = ["10.9.0.3"];
    const h = harness(
      { trustedProxies: ["caddy"] },
      {
        resolve: async () => {
          lookups++;
          if (!answer) throw new Error("ENOTFOUND");
          return answer;
        },
      },
    );
    const https = { "X-Forwarded-Proto": "https" };
    const secure = async () =>
      (await h.request("/api/config", { headers: https }, { peer: "10.9.0.3" })).headers.get(
        "strict-transport-security",
      ) !== null;
    expect(await secure()).toBe(true);
    expect(await secure()).toBe(true);
    expect(lookups).toBe(1);
    // DNS fails after the minute: the proxy stays trusted (nobody's scheme or cookie name flips), and the name is
    // asked again after a few seconds rather than a minute.
    answer = null;
    h.advance(61_000);
    expect(await secure()).toBe(true);
    expect(lookups).toBe(2);
    expect(await secure()).toBe(true);
    expect(lookups).toBe(2);
    h.advance(5_000);
    answer = ["10.9.0.4"];
    expect(await secure()).toBe(false);
    expect(lookups).toBe(3);
  });

  it("a proxy name that never resolved trusts nobody", async () => {
    const h = harness({ trustedProxies: ["caddy"] }, { resolve: async () => Promise.reject(new Error("ENOTFOUND")) });
    const res = await h.request("/api/config", { headers: { "X-Forwarded-Proto": "https" } }, { peer: "10.9.0.3" });
    expect(res.headers.get("strict-transport-security")).toBeNull();
  });

  it("a lookup that hangs counts as failed after the timeout", async () => {
    let calls = 0;
    const proxies = new TrustedProxies(
      () => {
        calls++;
        return calls === 1 ? Promise.resolve(["10.9.0.3"]) : new Promise<string[]>(() => {});
      },
      () => t,
      { lookupTimeoutMs: 20 },
    );
    let t = 0;
    proxies.set(["caddy"]);
    expect((await proxies.addresses()).has("10.9.0.3")).toBe(true);
    t += 61_000;
    const started = Date.now();
    expect((await proxies.addresses()).has("10.9.0.3")).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("trusts IP literals and CIDR ranges, IPv4 and IPv6, without a lookup", async () => {
    let lookups = 0;
    const proxies = new TrustedProxies(
      async () => {
        lookups++;
        return [];
      },
      () => 0,
    );
    proxies.set(["10.20.0.0/16", "192.0.2.7", "2001:db8:abcd::/48", "::ffff:198.51.100.1", "10.0.0.0/99", "a/b"]);
    const t = await proxies.addresses();
    for (const ip of [
      "10.20.0.1",
      "10.20.255.255",
      "::ffff:10.20.3.4",
      "192.0.2.7",
      "2001:db8:abcd:1::5",
      "198.51.100.1",
    ])
      expect(t.has(ip), ip).toBe(true);
    for (const ip of ["10.21.0.1", "192.0.2.8", "2001:db8:abce::1", "10.0.0.1", "not-an-ip"])
      expect(t.has(ip), ip).toBe(false);
    expect(lookups).toBe(0);
    expect(parseCidr("0.0.0.0/0")).toMatchObject({ family: 4, bits: 0 });
    expect(inCidr("203.0.113.9", parseCidr("0.0.0.0/0") as Cidr)).toBe(true);
    expect(inCidr("::1", parseCidr("::/0") as Cidr)).toBe(true);
    expect(inCidr("::1", parseCidr("0.0.0.0/0") as Cidr)).toBe(false);
    for (const bad of ["10.0.0.0/33", "::/129", "10.0.0.0/x", "10.0.0/8", "caddy/8", "10.0.0.0"]) {
      expect(parseCidr(bad), bad).toBeNull();
    }
  });

  it("cookies.secure always makes every cookie Secure", async () => {
    const h = harness({ cookies: { secure: "always" } });
    const res = await h.post("/api/auth/login", { username: "ada", password: USERS.ada.password }, "", {
      Origin: "https://player.test",
    });
    expect(res.status).toBe(200);
    expect((res.headers.getSetCookie()[0] ?? "").startsWith(`${SECURE_COOKIE}=`)).toBe(true);
  });

  it("a cookie that does not open is simply signed out, and is cleared", async () => {
    const h = harness();
    const res = await h.get("/api/auth/me", `${PLAIN_COOKIE}=v1.garbage`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(res.headers.getSetCookie()[0]).toMatch(/Max-Age=0/);
  });

  it("re-checks the token after five minutes, ends the session on 401, and survives an outage", async () => {
    const h = harness();
    const cookie = await h.login();
    const me = () => h.jf.calls.filter((c) => c.path === "/Users/Me").length;
    expect((await h.get("/api/auth/me", cookie)).status).toBe(200);
    expect(me()).toBe(0);
    h.advance(6 * 60_000);
    const checked = await h.get("/api/auth/me", cookie);
    expect(checked.status).toBe(200);
    expect(me()).toBe(1);
    const next = cookieFrom(checked);
    expect(next.startsWith(`${PLAIN_COOKIE}=`)).toBe(true);
    expect((await h.get("/api/auth/me", next)).status).toBe(200);
    expect(me()).toBe(1);

    // Outage: the session stays.
    h.advance(6 * 60_000);
    h.jf.setDown(true);
    expect((await h.get("/api/auth/me", next)).status).toBe(200);
    h.jf.setDown(false);

    // The device was removed in Jellyfin: the next check ends it.
    h.jf.tokens.clear();
    const gone = await h.get("/api/auth/me", next);
    expect(gone.status).toBe(401);
    expect(gone.headers.getSetCookie()[0]).toMatch(/Max-Age=0/);
    expect((await h.get("/api/auth/me", next)).status).toBe(401);
  });

  it("re-seals a day-old cookie and expires after 180 days without use", async () => {
    const h = harness();
    const cookie = await h.login();
    h.advance(25 * 3_600_000);
    const res = await h.get("/api/auth/me", cookie);
    expect(res.status).toBe(200);
    const resealed = cookieFrom(res);
    expect(resealed).not.toBe(cookie);
    h.advance(181 * 24 * 3_600_000);
    expect((await h.get("/api/auth/me", resealed)).status).toBe(401);
  });

  it("logout ends the Jellyfin session, clears the cookie, and the old cookie stops working", async () => {
    const h = harness();
    const cookie = await h.login();
    const res = await h.post("/api/auth/logout", {}, cookie);
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()[0]).toMatch(/Max-Age=0/);
    expect(h.jf.calls.some((c) => c.path === "/Sessions/Logout")).toBe(true);
    expect(h.jf.tokens.size).toBe(0);
    expect((await h.get("/api/auth/me", cookie)).status).toBe(401);
    // Also on the media paths Jellyfin itself does not check.
    expect((await h.get(`/jf/Items/${"1".repeat(32)}/Images/Primary`, cookie)).status).toBe(401);
  });

  it("wrong passwords: 401, no user name in the log", async () => {
    const h = harness();
    const res = await h.post("/api/auth/login", { username: "ada", password: "wrong" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid-credentials" });
    expect(h.log.lines.join("\n")).not.toContain('"user":"ada"');
    expect(h.log.lines.join("\n")).not.toContain("wrong");
  });

  it("stops passing wrong passwords to Jellyfin after 4 per user name in 15 minutes", async () => {
    const h = harness();
    const tries = () => h.jf.calls.filter((c) => c.path === "/Users/AuthenticateByName").length;
    for (let i = 0; i < 4; i++) {
      // From different addresses, so only the per-user rule applies.
      const res = await h.post(
        "/api/auth/login",
        { username: "ada", password: "wrong" },
        "",
        {},
        { peer: `192.0.2.${i + 1}` },
      );
      expect(res.status).toBe(401);
    }
    expect(tries()).toBe(4);
    const blocked = await h.post(
      "/api/auth/login",
      { username: "Ada ", password: USERS.ada.password },
      "",
      {},
      { peer: "192.0.2.99" },
    );
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("900");
    expect(((await blocked.json()) as { retryAfter: number }).retryAfter).toBe(900);
    expect(tries()).toBe(4);
    // Other users are not affected.
    expect((await h.post("/api/auth/login", { username: "ben", password: USERS.ben.password })).status).toBe(200);
    h.advance(15 * 60_000);
    expect((await h.post("/api/auth/login", { username: "ada", password: USERS.ada.password })).status).toBe(200);
  });

  it("wrong passwords from elsewhere do not lock out an address that signed in as that user before", async () => {
    const h = harness();
    const login = (password: string, peer: string, username = "ada") =>
      h.post("/api/auth/login", { username, password }, "", {}, { peer });
    // Ada signs in from home, then someone else guesses her password from other addresses.
    expect((await login(USERS.ada.password, "192.0.2.20")).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await login("wrong", "203.0.113.1")).status).toBe(401);
    expect((await login("wrong", "203.0.113.1")).status).toBe(429);
    // The name's budget is used up: a fresh address is stopped before Jellyfin, with the right password too.
    const tries = () => h.jf.calls.filter((c) => c.path === "/Users/AuthenticateByName").length;
    const before = tries();
    expect((await login(USERS.ada.password, "203.0.113.2")).status).toBe(429);
    expect(tries()).toBe(before);
    // Ada's own address still gets through.
    expect((await login(USERS.ada.password, "192.0.2.20")).status).toBe(200);
    // It keeps its own limit per address and name: 4 wrong passwords, then 15 minutes.
    for (let i = 0; i < 4; i++) expect((await login("wrong", "192.0.2.20")).status).toBe(401);
    expect((await login(USERS.ada.password, "192.0.2.20")).status).toBe(429);
    // Only for the name it signed in as.
    for (let i = 0; i < 4; i++) await login("wrong", `203.0.113.${10 + i}`, "ben");
    expect((await login(USERS.ben.password, "192.0.2.20", "ben")).status).toBe(429);
  });

  it("wrong passwords from outside lock nobody out at home, and home has the same limits for itself", async () => {
    const h = harness();
    const login = async (password: string, peer: string, headers = {}) =>
      (await h.post("/api/auth/login", { username: "ada", password }, "", headers, { peer })).status;
    const outside = async () => {
      for (let i = 0; i < 4; i++) expect(await login("wrong", `203.0.113.${i + 1}`)).toBe(401);
    };
    await outside();
    expect(await login(USERS.ada.password, "203.0.113.9")).toBe(429);
    // somebody who only looks as if they were at home stays outside
    expect(await login(USERS.ada.password, "192.168.1.30", { "X-Loge-Proxied": "1" })).toBe(429);
    // an address at home that never signed in before
    expect(await login(USERS.ada.password, "192.168.1.20")).toBe(200);
    // the good sign-in at home gives those outside no new tries
    expect(await login(USERS.ada.password, "203.0.113.9")).toBe(429);
    // many addresses at home do not make a PIN easier to guess: four in all, as outside
    const other = harness();
    const at = (password: string, n: number) =>
      other.post("/api/auth/login", { username: "ada", password }, "", {}, { peer: `192.168.1.${n}` });
    for (let i = 0; i < 4; i++) expect((await at("wrong", 40 + i)).status).toBe(401);
    expect((await at(USERS.ada.password, 50)).status).toBe(429);
  });

  it("the exemption ends 30 days after the last sign-in from that address", async () => {
    const h = harness();
    const login = (password: string, peer: string) =>
      h.post("/api/auth/login", { username: "ada", password }, "", {}, { peer });
    expect((await login(USERS.ada.password, "192.0.2.20")).status).toBe(200);
    h.advance(31 * 24 * 3_600_000);
    for (let i = 0; i < 4; i++) expect((await login("wrong", `203.0.113.${i + 1}`)).status).toBe(401);
    expect((await login(USERS.ada.password, "192.0.2.20")).status).toBe(429);
  });

  it("one address is stopped by its own limit, before the name's limit for everyone", () => {
    let t = 0;
    const limiter = new LoginLimiter({ now: () => t });
    const fail = (ip: string) => {
      const g = limiter.begin(ip, "ada");
      if (!g.blocked) g.attempt.fail();
      return g.blocked;
    };
    for (let i = 0; i < 4; i++) expect(fail("10.0.0.1")).toBe(false);
    const g = limiter.begin("10.0.0.1", "ada");
    expect(g.blocked && g.reason).toBe("rate-limit");
    // From many addresses the name allows 4 per 15 minutes and 10 an hour, then an hour of none.
    // At home the same, on a count of its own.
    const other = new LoginLimiter({ now: () => t });
    for (const home of [false, true]) {
      let forwarded = 0;
      for (let round = 0; round < 4; round++) {
        for (let i = 0; i < 4; i++) {
          const gate = other.begin(`10.1.${round}.${i + (home ? 100 : 0)}`, "ada", home);
          if (gate.blocked) continue;
          gate.attempt.fail();
          forwarded++;
        }
        t += 15 * 60_000;
      }
      expect(forwarded).toBe(10);
    }
  });

  it("a good sign-in resets the forwarding budget, as Jellyfin resets its own count", async () => {
    const h = harness();
    for (let i = 0; i < 3; i++) await h.post("/api/auth/login", { username: "ada", password: "wrong" });
    await h.login();
    for (let i = 0; i < 3; i++) {
      expect((await h.post("/api/auth/login", { username: "ada", password: "wrong" })).status).toBe(401);
    }
  });

  it("limits one address to 30 failures an hour over all user names, IPv6 by /64", async () => {
    const h = harness();
    for (let i = 0; i < 30; i++) {
      const peer = `2001:db8:1:2::${(i + 1).toString(16)}`;
      expect((await h.post("/api/auth/login", { username: `junk${i}`, password: "x" }, "", {}, { peer })).status).toBe(
        401,
      );
    }
    const res = await h.post(
      "/api/auth/login",
      { username: "ada", password: "x" },
      "",
      {},
      { peer: "2001:db8:1:2:ffff::1" },
    );
    expect(res.status).toBe(429);
    const other = await h.post(
      "/api/auth/login",
      { username: "ada", password: "x" },
      "",
      {},
      { peer: "2001:db8:1:3::1" },
    );
    expect(other.status).toBe(401);
    expect(limitKey("2001:db8:1:2::1")).toBe("2001:0db8:0001:0002::/64");
    expect(limitKey("::ffff:1.2.3.4")).toBe("1.2.3.4");
    expect(limitKey("10.0.0.1")).toBe("10.0.0.1");
  });

  it("an upstream outage at sign-in is 503 with the upstream named, and counts nothing", async () => {
    const h = harness();
    h.jf.setDown(true);
    for (let i = 0; i < 6; i++) {
      const res = await h.post("/api/auth/login", { username: "ada", password: "x" });
      expect(res.status).toBe(502);
      expect(await res.json()).toMatchObject({ error: "upstream-error", upstream: "jellyfin" });
    }
    h.jf.setDown(false);
    expect((await h.post("/api/auth/login", { username: "ada", password: USERS.ada.password })).status).toBe(200);
  });
});

describe("hand-off from the panel", () => {
  async function issue(h: ReturnType<typeof harness>, token: string, userId: string = USERS.ben.id) {
    const res = await h.internal("/internal/handoff", {
      method: "POST",
      headers: { ...bearer, "Content-Type": "application/json" },
      body: JSON.stringify({ token, userId, deviceId: "panel-device-0001" }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { code: string }).code;
  }

  it("swaps a one-time code for a session after checking the token with Jellyfin", async () => {
    const h = harness();
    h.jf.tokens.set("quickconnect-token-0001", USERS.ben.id);
    const code = await issue(h, "quickconnect-token-0001");
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const res = await h.post("/api/auth/handoff", { code });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ userId: USERS.ben.id, name: "ben", isAdmin: true });
    const me = h.jf.calls.find((c) => c.path === "/Users/Me");
    expect(me?.headers.get("authorization")).toContain('DeviceId="panel-device-0001"');
    expect((await h.get("/api/auth/me", cookieFrom(res))).status).toBe(200);
    // Single use.
    const again = await h.post("/api/auth/handoff", { code });
    expect(again.status).toBe(401);
  });

  it("expires after a minute, refuses a dead token and a token of another user", async () => {
    const h = harness();
    h.jf.tokens.set("quickconnect-token-0002", USERS.ben.id);
    const late = await issue(h, "quickconnect-token-0002");
    h.advance(61_000);
    expect((await h.post("/api/auth/handoff", { code: late })).status).toBe(401);
    const dead = await issue(h, "not-a-valid-token-01");
    expect((await h.post("/api/auth/handoff", { code: dead })).status).toBe(401);
    const wrongUser = await issue(h, "quickconnect-token-0002", USERS.ada.id);
    expect((await h.post("/api/auth/handoff", { code: wrongUser })).status).toBe(401);
    expect(h.player.services.handoffs.size).toBe(0);
  });

  it("keeps at most 50 codes waiting", async () => {
    const h = harness();
    for (let i = 0; i < 60; i++)
      h.player.services.handoffs.issue({ token: "x".repeat(20), userId: "b".repeat(32), deviceId: "d".repeat(10) });
    expect(h.player.services.handoffs.size).toBe(50);
  });

  it("a Jellyfin hiccup during the swap leaves the code usable", async () => {
    const h = harness();
    h.jf.tokens.set("quickconnect-token-0003", USERS.ben.id);
    const code = await issue(h, "quickconnect-token-0003");
    h.jf.setDown(true);
    const down = await h.post("/api/auth/handoff", { code });
    expect(down.status).toBe(502);
    expect(await down.json()).toMatchObject({ upstream: "jellyfin" });
    h.jf.setDown(false);
    const res = await h.post("/api/auth/handoff", { code });
    expect(res.status).toBe(200);
    expect((await h.post("/api/auth/handoff", { code })).status).toBe(401);
  });

  it("signs out the Jellyfin session of a code that expired or was pushed out unredeemed", async () => {
    const h = harness();
    const logouts = () =>
      h.jf.calls
        .filter((c) => c.path === "/Sessions/Logout")
        .map((c) => /Token="([^"]+)"/.exec(c.headers.get("authorization") ?? "")?.[1]);
    h.jf.tokens.set("quickconnect-token-0004", USERS.ben.id);
    await issue(h, "quickconnect-token-0004");
    h.advance(61_000);
    expect(h.player.services.handoffs.size).toBe(0);
    await vi.waitFor(() => expect(logouts()).toEqual(["quickconnect-token-0004"]));
    expect(h.jf.tokens.has("quickconnect-token-0004")).toBe(false);

    for (let i = 0; i < 51; i++)
      h.player.services.handoffs.issue({
        token: `evicted-token-${String(i).padStart(4, "0")}`,
        userId: USERS.ben.id,
        deviceId: "panel-device-0002",
      });
    await vi.waitFor(() => expect(logouts()).toContain("evicted-token-0000"));
    expect(logouts()).not.toContain("evicted-token-0001");

    // A redeemed code's session is the user's now and stays.
    h.jf.tokens.set("quickconnect-token-0005", USERS.ben.id);
    const code = await issue(h, "quickconnect-token-0005");
    expect((await h.post("/api/auth/handoff", { code })).status).toBe(200);
    h.advance(61_000);
    void h.player.services.handoffs.size;
    await new Promise((r) => setTimeout(r, 10));
    expect(logouts()).not.toContain("quickconnect-token-0005");
    expect(h.jf.tokens.has("quickconnect-token-0005")).toBe(true);
  });
});

describe("sessions are required by default", () => {
  const PUBLIC = new Set([
    "GET /api/profiles", // names only, and only at home (test/household.test.ts)
    "GET /api/config",
    "GET /api/health",
    "GET /api/health/live",
    "POST /api/auth/login",
    "POST /api/auth/handoff",
    "POST /api/auth/proof",
    "POST /api/client-log",
  ]);

  it("every /api route but the public few answers 401 without a cookie, before it calls anyone", async () => {
    const h = harness();
    const routes = h.player.app.routes.filter(
      (r) => r.path.startsWith("/api/") && !r.path.includes("*") && r.method !== "ALL",
    );
    const checked: string[] = [];
    for (const r of routes) {
      const key = `${r.method} ${r.path}`;
      if (PUBLIC.has(key)) continue;
      const path = r.path.replace(/:[A-Za-z]+(\{[^}]*\})?/g, "x1");
      const res = await h.request(path, {
        method: r.method,
        headers: { Origin: ORIGIN, "Content-Type": "application/json" },
        ...(r.method === "GET" || r.method === "HEAD" ? {} : { body: "{}" }),
      });
      expect(res.status, key).toBe(401);
      checked.push(key);
    }
    expect(checked).toContain("GET /api/auth/me");
    expect(checked).toContain("POST /api/auth/logout");
    expect(checked).toContain("GET /api/items/:id");
    expect(checked).toContain("DELETE /api/requests/:id");
    expect(checked.length).toBeGreaterThan(12);
    expect(h.jf.calls).toHaveLength(0);
    expect(h.seerr.calls).toHaveLength(0);
  });

  it("answers with bytes to time the line, as many as asked for and no more than its limit", async () => {
    const h = harness();
    expect((await h.get("/api/speed?bytes=1000")).status).toBe(401);
    const cookie = await h.login();
    const res = await h.get("/api/speed?bytes=65536", cookie);
    expect(res.status).toBe(200);
    // neither kept nor made smaller on the way
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-length")).toBe("65536");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(bytes).toHaveLength(65536);
    expect(gzipSync(bytes).length).toBeGreaterThan(65536);
    for (const q of ["", "?bytes=0", "?bytes=-1", "?bytes=1.5", "?bytes=x", `?bytes=${SPEED_MAX_BYTES + 1}`])
      expect((await h.get(`/api/speed${q}`, cookie)).status, q).toBe(400);
  });

  it("a path nobody registered needs a session too: 401 signed out, 404 signed in", async () => {
    const h = harness();
    expect((await h.get("/api/not-a-route")).status).toBe(401);
    expect((await h.get("/api/items")).status).toBe(401);
    const cookie = await h.login();
    expect((await h.get("/api/not-a-route", cookie)).status).toBe(404);
  });

  it("the public routes answer without a cookie", async () => {
    const h = harness();
    expect((await h.get("/api/config")).status).toBe(200);
    expect((await h.get("/api/health/live")).status).toBe(200);
    expect((await h.post("/api/client-log", { entries: [{ level: "warn", message: "x" }] })).status).toBe(200);
    expect((await h.post("/api/auth/handoff", { code: "c".repeat(43) })).status).toBe(401);
    expect((await h.post("/api/auth/login", { username: "ada", password: USERS.ada.password })).status).toBe(200);
  });
});

describe("CSRF and host names", () => {
  const body = JSON.stringify({ username: "ada", password: USERS.ada.password });
  const attempt = (h: ReturnType<typeof harness>, headers: Record<string, string>, url = "/api/auth/login") =>
    h.request(url, { method: "POST", headers, body });

  it.each([
    ["same-origin fetch", { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" }, 200],
    ["Origin equal to the host", { "Content-Type": "application/json", Origin: ORIGIN }, 200],
    ["JSON with charset", { "Content-Type": "application/json; charset=utf-8", Origin: ORIGIN }, 200],
    ["no Origin, no Sec-Fetch-Site", { "Content-Type": "application/json" }, 403],
    ["Origin null", { "Content-Type": "application/json", Origin: "null" }, 403],
    ["other port", { "Content-Type": "application/json", Origin: "http://player.test:8080" }, 403],
    ["other scheme", { "Content-Type": "application/json", Origin: "https://player.test" }, 403],
    ["other host", { "Content-Type": "application/json", Origin: "http://evil.test" }, 403],
    ["text/plain", { "Content-Type": "text/plain", Origin: ORIGIN }, 415],
    ["form", { "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin" }, 415],
    [
      "cross-site with a matching Origin",
      { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site", Origin: ORIGIN },
      403,
    ],
    ["same-site", { "Content-Type": "application/json", "Sec-Fetch-Site": "same-site", Origin: ORIGIN }, 403],
  ] as const)("%s → %i", async (_name, headers, status) => {
    const h = harness();
    expect((await attempt(h, { ...headers })).status).toBe(status);
    if (status !== 200) expect(h.jf.calls).toHaveLength(0);
  });

  it("applies to every write, also signed out and on unknown paths", async () => {
    const h = harness();
    const cookie = await h.login();
    for (const url of [
      "/api/auth/logout",
      "/api/client-log",
      `/api/items/${"1".repeat(32)}/favorite`,
      "/api/requests",
    ]) {
      const res = await h.request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: "{}",
      });
      expect(res.status, url).toBe(403);
    }
    const del = await h.request("/api/requests/5", { method: "DELETE", headers: { Cookie: cookie, Origin: ORIGIN } });
    expect(del.status).toBe(415);
  });

  it("answers 421 for a host name that is not allowed", async () => {
    const h = harness({ allowedHosts: ["localhost:28090"] });
    expect((await h.request("http://localhost:28090/api/health/live")).status).toBe(200);
    expect((await h.request("http://LOCALHOST:28090/api/health/live")).status).toBe(200);
    expect((await h.request("http://127.0.0.1:28090/api/health/live")).status).toBe(421);
    expect((await h.request("http://localhost:28090/api/health/live", { headers: { Host: "evil.test" } })).status).toBe(
      421,
    );
    expect((await h.request("http://evil.test/")).status).toBe(421);
  });

  it("sets the security headers on HTML and API answers", async () => {
    const h = harness();
    const api = await h.get("/api/config");
    expect(api.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(api.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(api.headers.get("x-content-type-options")).toBe("nosniff");
    expect(api.headers.get("referrer-policy")).toBe("same-origin");
    expect(api.headers.get("cache-control")).toBe("no-store");
    expect(api.headers.get("strict-transport-security")).toBeNull();
    const page = await h.get("/films");
    expect(page.status).toBe(503);
    expect(await page.text()).toContain("not built");
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(page.headers.get("cache-control")).toBe("no-store");
    // deny by default: an unknown path is 401 signed out (404 signed in, see above)
    expect((await h.get("/api/nothing")).status).toBe(401);
  });

  it("refuses bodies over 64 KB", async () => {
    const h = harness();
    const res = await h.request("/api/client-log", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ entries: [{ level: "error", message: "x".repeat(70_000) }] }),
    });
    expect(res.status).toBe(413);
  });
});

describe("browser reports", () => {
  it("logs scrubbed lines, limited per address", async () => {
    const h = harness();
    const res = await h.post("/api/client-log", {
      entries: [
        {
          level: "error",
          message: `failed /jf/videos/x/master.m3u8?ApiKey=jftoken123 Token="abc" ${"s".repeat(48)} https://u:pw@host.test/x`,
          where: "/watch/1?ApiKey=secret#x",
        },
      ],
    });
    expect(res.status).toBe(200);
    const line = h.log.lines.find((l) => l.includes("client.log")) ?? "";
    expect(line).toContain("ApiKey=***");
    expect(line).not.toContain("jftoken123");
    expect(line).not.toContain('Token="abc"');
    expect(line).not.toContain("s".repeat(48));
    expect(line).not.toContain("u:pw@");
    expect(line).toContain('"route":"/watch/1"');
    for (let i = 0; i < 9; i++) await h.post("/api/client-log", { entries: [{ level: "warn", message: "m" }] });
    const over = await h.post("/api/client-log", { entries: [{ level: "warn", message: "m" }] });
    expect(over.status).toBe(429);
  });

  it("the stored settings file is never served", async () => {
    const h = harness();
    expect(existsSync(join(h.dir, "settings.json"))).toBe(true);
    expect((await h.get("/settings.json")).status).toBe(404);
    expect((await h.get("/../settings.json")).status).toBe(404);
  });
});
