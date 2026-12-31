import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { Docker } from "../src/docker.ts";
import { buildApi, caddyAddresses, clientAddress } from "../src/panel/api.ts";
import type { PanelAuth } from "../src/panel/auth.ts";
import { Runner } from "../src/panel/runner.ts";
import { createApp } from "../src/panel/server.ts";
import { Store } from "../src/secrets.ts";

// production defaults (better-auth decides cookie flags on it)
process.env.NODE_ENV = "production";

const dir = mkdtempSync(join(tmpdir(), "loge-panel-"));
const fakeDocker = { listContainers: async () => [], inspect: async () => undefined } as unknown as Docker;
let app: Awaited<ReturnType<typeof createApp>>["app"];
let token: string;

const H = { "Content-Type": "application/json", Host: "panel.test", Origin: "http://panel.test" };
const post = (path: string, body: unknown, cookie = "") =>
  app.request(path, { method: "POST", headers: { ...H, Cookie: cookie }, body: JSON.stringify(body) });
const cookieOf = (r: Response) =>
  r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
/** What the panel's page sends after a sign-in: the session cookie and the API token from the sign-in's answer. */
const signedIn = (r: Response) => ({ ...H, Cookie: cookieOf(r), "X-Loge-Token": r.headers.get("x-loge-token") ?? "" });
const signIn = () => post("/api/auth/sign-in/username", { username: "admin", password: "correct horse" });

beforeAll(async () => {
  const made = await createApp(dir, fakeDocker);
  app = made.app;
  token = made.auth.token() ?? "";
});

describe("panel setup and auth", () => {
  it("is locked before setup", async () => {
    const s = await (await app.request("/api/state", { headers: H })).json();
    expect(s).toMatchObject({ admin: false, user: null, setupDone: false });
    expect((await app.request("/api/config", { headers: H })).status).toBe(401);
    expect(
      (await post("/api/auth/sign-up/email", { email: "a@b.c", password: "x".repeat(12), name: "x" })).status,
    ).toBe(404);
  });

  it("needs the setup token before the admin can be created", async () => {
    expect(token).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect((await post("/api/setup/admin", { user: "admin", password: "correct horse" })).status).toBe(403);
    const wrong = await post("/api/setup/token", { token: "AAAA-BBBB-CCCC" });
    expect(wrong.status).toBe(403);
    // after a restart the log holds an older token, too: the message says which one counts
    expect(((await wrong.json()) as { error: string }).error).toMatch(/last one in the log.*restart/);
    const ok = await post("/api/setup/token", { token: token.toLowerCase() });
    expect(ok.status).toBe(200);
    const setup = cookieOf(ok);
    expect(setup).toMatch(/^loge_setup=/);
    expect((await post("/api/setup/admin", { user: "admin", password: "short" }, setup)).status).toBe(400);
    const made = await post("/api/setup/admin", { user: "admin", password: "correct horse" }, setup);
    expect(made.status).toBe(200);
    const session = cookieOf(made);
    expect(session).toMatch(/^better-auth\.session_token=/);
    expect(made.headers.getSetCookie().join()).not.toMatch(/Secure/);
    const { apiToken } = (await made.json()) as { apiToken: string };
    expect(apiToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const cfg = await app.request("/api/config", { headers: { ...H, Cookie: session, "X-Loge-Token": apiToken } });
    expect(cfg.status).toBe(200);
    expect(await cfg.json()).toMatchObject({ valid: false, config: { admin: { user: "admin" } } });
    // the token is spent
    expect((await post("/api/setup/token", { token })).status).toBe(409);
  });

  it("signs in by user name and refuses wrong passwords", async () => {
    expect((await post("/api/auth/sign-in/username", { username: "admin", password: "wrong one!!" })).status).toBe(401);
    const r = await signIn();
    expect(r.status).toBe(200);
    const s = await (await app.request("/api/state", { headers: signedIn(r) })).json();
    expect(s).toMatchObject({ admin: true, user: "admin" });
  });

  it("does not open the API for the session cookie alone (#26)", async () => {
    // a service on another port of the host gets the cookie from the browser; replayed, it must open nothing
    const r = await signIn();
    const cookie = cookieOf(r);
    const token = r.headers.get("x-loge-token") ?? "";
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const get = (path: string, extra: Record<string, string> = {}) =>
      app.request(path, { headers: { ...H, Cookie: cookie, ...extra } });
    for (const path of [
      "/api/config",
      "/api/services",
      "/api/update",
      "/api/run",
      "/api/run/events",
      "/api/run/logs",
      "/api/jobs",
    ])
      expect((await get(path)).status, path).toBe(401);
    expect((await post("/api/apply", {}, cookie)).status).toBe(401);
    const put = await app.request("/api/config", {
      method: "PUT",
      headers: { ...H, Cookie: cookie },
      body: JSON.stringify({ storage: { media: "/srv/evil", downloads: "/srv/evil/dl", uid: 0 } }),
    });
    expect(put.status).toBe(401);
    // the cookie alone does not even count as signed in
    expect(await (await get("/api/state")).json()).toMatchObject({ user: null });
    // nothing hands the token out for the cookie: not the session endpoint, not a header of any answer
    const session = await get("/api/auth/get-session");
    expect(await session.text()).not.toContain(token);
    expect(session.headers.get("x-loge-token")).toBeNull();
    // a wrong token, or the token of another session, is refused; the right pair works
    expect((await get("/api/config", { "X-Loge-Token": "x".repeat(43) })).status).toBe(401);
    const other = await signIn();
    expect(other.headers.get("x-loge-token")).not.toBe(token);
    expect((await get("/api/config", { "X-Loge-Token": other.headers.get("x-loge-token") ?? "" })).status).toBe(401);
    expect((await get("/api/config", { "X-Loge-Token": token })).status).toBe(200);
    // signed out, the pair is worth nothing
    const out = await app.request("/api/auth/sign-out", {
      method: "POST",
      headers: { ...H, Cookie: cookie },
      body: "{}",
    });
    expect(out.status).toBe(200);
    expect((await get("/api/config", { "X-Loge-Token": token })).status).toBe(401);
    // a failed sign-in hands out nothing
    const bad = await post("/api/auth/sign-in/username", { username: "admin", password: "wrong one!!" });
    expect(bad.headers.get("x-loge-token")).toBeNull();
  });

  it("serves only the sign-in the panel uses (#28)", async () => {
    // the e-mail sign-in has better-auth's default limit (3 per 10 s), counted apart from the user-name one
    const email = await post("/api/auth/sign-in/email", { email: "admin@loge.invalid", password: "correct horse" });
    expect(email.status).toBe(404);
    expect(email.headers.getSetCookie()).toEqual([]);
    for (const path of [
      "/api/auth/sign-in/email/",
      "/api/auth//sign-in/email",
      "/api/auth/sign-in/%65mail",
      "/api/auth/SIGN-IN/EMAIL",
      "/api/auth/sign-in/../sign-in/email",
    ])
      expect((await post(path, { email: "admin@loge.invalid", password: "correct horse" })).status, path).toBe(404);
    // nor does it tell a stranger which user name exists, or change the account with the cookie alone
    expect((await post("/api/auth/is-username-available", { username: "admin" })).status).toBe(404);
    const r = await post("/api/auth/sign-in/username", { username: "admin", password: "correct horse" });
    expect((await post("/api/auth/update-user", { name: "x", username: "x" }, cookieOf(r))).status).toBe(404);
    const s = await app.request("/api/auth/get-session", { headers: { ...H, Cookie: cookieOf(r) } });
    expect(((await s.json()) as { user: { username: string } }).user.username).toBe("admin");
  });

  it("saves loge.yaml once the storage section makes it valid", async () => {
    const me = signedIn(await signIn());
    const put = (body: unknown) =>
      app.request("/api/config", { method: "PUT", headers: me, body: JSON.stringify(body) });
    expect(await (await put({ storage: { media: "/etc", downloads: "/etc/dl" } })).json()).toMatchObject({
      valid: false,
    });
    expect(await (await put({ storage: { media: "/srv/m", downloads: "/srv/m/dl" }, step: "access" })).json()).toEqual({
      valid: true,
    });
    const cfg = (await (await app.request("/api/config", { headers: me })).json()) as {
      config: { storage: { uid: number } };
      step: string;
    };
    expect(cfg.config.storage.uid).toBe(1000);
    expect(cfg.step).toBe("access");
    // A patch may pass field validation and still violate cross-section rules.
    const { Store } = await import("../src/secrets.ts");
    const store = new Store(dir);
    store.setSecret("acme-root.pem", "old root");
    store.setSecret("nas.pass", "old password");
    const rejected = await put({
      mode: "streaming",
      plugins: ["core", "downloads"],
      secrets: { nasPassword: "new password", debridKey: "new key", acmeRoot: "", jellyfinKey: "new key" },
    });
    expect(rejected.status).toBe(400);
    expect(store.hasSecret("debrid.key")).toBe(false);
    expect(store.hasSecret("jellyfin.apikey")).toBe(false);
    expect(store.secret("nas.pass")).toBe("old password");
    expect(store.secret("acme-root.pem")).toBe("old root");
    // saving one section leaves the others alone (zod would fill their defaults)
    await put({ mode: "download", plugins: ["core", "downloads"] });
    await put({ sources: { indexers: ["x"] } });
    const after = (await (await app.request("/api/config", { headers: me })).json()) as {
      config: { plugins: string[]; mode: string };
    };
    expect(after.config).toMatchObject({ plugins: ["core", "downloads"], mode: "download" });
    // valid file never turns invalid
    expect((await put({ storage: { media: "/proc", downloads: "/proc/x" } })).status).toBe(400);
  });

  it("saves the player's proxy, and the panel's own sign-in does not depend on it (#57)", async () => {
    const me = signedIn(await signIn());
    const put = (player: unknown) =>
      app.request("/api/config", {
        method: "PUT",
        headers: me,
        body: JSON.stringify({ access: { mode: "proxy" }, player }),
      });
    const player = { trustedProxies: ["192.168.20.10"], cookies: "always", newRequesters: "auto" };
    expect(await (await put(player)).json()).toEqual({ valid: true });
    const read = async () =>
      ((await (await app.request("/api/config", { headers: me })).json()) as { config: { player: unknown } }).config
        .player;
    expect(await read()).toEqual(player);
    for (const [bad, why] of [
      ["a/b", /player\.trustedProxies\.0: an IP address, a CIDR range/],
      ["0.0.0.0/0", /too wide/],
      ["127.0.0.1", /never your proxy's address/],
    ] as const) {
      const r = await put({ ...player, trustedProxies: [bad] });
      expect(r.status, bad).toBe(400);
      expect(((await r.json()) as { error: string }).error).toMatch(why);
    }
    expect(await read()).toEqual(player);
    // over plain http, with a proxy named that this request does not come through
    expect((await signIn()).status).toBe(200);
  });

  it("knows this host's addresses as a proxy on it has them, and does without before the first Apply", async () => {
    const front = async (docker: unknown) => {
      const api = buildApi({
        dataDir: dir,
        store: new Store(dir),
        docker: docker as Docker,
        auth: { apiUser: async () => "admin" } as unknown as PanelAuth,
        clientIp: async () => "x",
      });
      return (await api.request("/access/front", { headers: H })).json();
    };
    const base = { listContainers: async () => [], hasImage: async () => false };
    const network = { IPAM: { Config: [{ Gateway: "fd00::1" }, { Gateway: "172.18.0.1" }] } };
    expect(await front({ ...base, call: async () => network })).toMatchObject({ gateway: "172.18.0.1", lan: null });
    expect(await front({ ...base, call: () => Promise.reject(new Error("no such network")) })).toMatchObject({
      gateway: null,
    });
  });

  it("refuses cross-site form posts and sends security headers", async () => {
    const r = await app.request("/api/apply", {
      method: "POST",
      headers: { Host: "panel.test", Origin: "http://evil.test", "Content-Type": "application/x-www-form-urlencoded" },
      body: "a=1",
    });
    expect(r.status).toBe(403);
    expect(r.headers.get("content-security-policy")).toContain("default-src 'self'");
  });
});

describe("run events", () => {
  it("replays the last run and ends the stream", async () => {
    const res = await app.request("/api/run/events", { headers: signedIn(await signIn()) });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(await res.text()).toBe("event: done\ndata: null\n\n");
  });

  it("keeps a silent stream open while a run goes (#89)", async () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "loge-events-")));
    const runner = new Runner(store);
    const auth = { apiUser: async () => "admin" } as unknown as PanelAuth;
    const api = buildApi({
      dataDir: dir,
      store,
      docker: fakeDocker,
      auth,
      clientIp: async () => "x",
      runner,
      keepAliveMs: 10,
    });
    runner.start("apply", async () => {
      await new Promise((r) => setTimeout(r, 80));
      return { seconds: 0, failed: 0, changed: 0, results: [] };
    });
    const text = await (await api.request("/run/events", { headers: H })).text();
    expect(text).toMatch(/apply started\n\n(: keep-alive\n\n)+event: done\n/);
  });
});

describe("profiles", () => {
  it("says when what is saved is not applied yet", async () => {
    const d = mkdtempSync(join(tmpdir(), "loge-pending-"));
    const store = new Store(d);
    const runner = new Runner(store);
    const auth = { apiUser: async () => "admin" } as unknown as PanelAuth;
    const api = buildApi({ dataDir: d, store, docker: fakeDocker, auth, clientIp: async () => "x", runner });
    const pending = async () =>
      ((await (await api.request("/profiles", { headers: H })).json()) as { pending: boolean }).pending;
    expect(await pending()).toBe(false);
    const last = { kind: "apply", at: "2026-01-01T00:00:00Z", seconds: 0, failed: 0, changed: 0, results: [] };
    store.set("panel.rev", 2);
    store.set("panel.lastApply", { ...last, rev: 1 });
    expect(await pending()).toBe(true);
    store.set("panel.lastApply", { ...last, rev: 2 });
    expect(await pending()).toBe(false);
    // an Apply that failed counts only when it got as far as the people and the player
    const people = { service: "jellyfin", step: "household profiles", status: "ok" };
    const failed = (service: string, step: string) => ({ service, step, status: "failed" });
    for (const [results, waits] of [
      [[failed("loge", "apply")], true],
      [[{ ...people, status: "failed" }], true],
      [[{ ...people, status: "skipped" }, failed("jellyfin", "health")], true],
      [[people, failed("player", "connect")], true],
      [[people, failed("sonarr", "health")], false],
    ] as const) {
      store.set("panel.lastApply", { ...last, rev: 2, failed: 1, results });
      expect(await pending(), JSON.stringify(results)).toBe(waits);
    }
  });
});

describe("rate limit", () => {
  it("rate-limits sign-in attempts", async () => {
    let last = 0;
    for (let i = 0; i < 12; i++)
      last = (await post("/api/auth/sign-in/username", { username: "admin", password: "nope nope nope" })).status;
    expect(last).toBe(429);
  });
});

describe("storage test secrets", () => {
  it("never replaces the saved NAS password", async () => {
    const { Desired } = await import("../src/panel/desired.ts");
    const { Store } = await import("../src/secrets.ts");
    const d = mkdtempSync(join(tmpdir(), "loge-desired-"));
    const store = new Store(d);
    const desired = new Desired(d, store);
    const storage = { nas: { type: "smb", server: "s", share: "m", user: "u" }, media: "/", downloads: "/dl" };
    store.set("panel.draft", { version: 1 });
    expect(desired.save({ storage }, { nasPassword: "right" })).toEqual({ valid: true });
    expect(desired.current()?.storage.nas).toMatchObject({ passwordFile: join(d, "secrets", "nas.pass") });
    const trial = desired.trial({ storage }, { nasPassword: "wrong" }) as {
      storage: { nas: { passwordFile: string } };
    };
    expect(trial.storage.nas.passwordFile).toMatch(/nas\.pass\.trial$/);
    expect(store.secret("nas.pass")).toBe("right");
    // a test without a typed password uses the saved one
    const kept = desired.trial({ storage }) as { storage: { nas: { passwordFile: string } } };
    expect(kept.storage.nas.passwordFile).toMatch(/nas\.pass$/);
  });
});

describe("config patches", () => {
  it("takes every section the panel's pages send", async () => {
    const { Desired, SECTIONS } = await import("../src/panel/desired.ts");
    const { Store } = await import("../src/secrets.ts");
    const { configSchema } = await import("../src/config.ts");
    const d = mkdtempSync(join(tmpdir(), "loge-desired-"));
    const desired = new Desired(d, new Store(d));
    desired.save({ content: ["movies"] });
    expect(desired.raw().content).toEqual(["movies"]);
    // every top-level field of loge.yaml except the fixed ones can be saved from the panel; `backup` is for hand edits
    const fixed = ["version", "admin", "backup"];
    expect([...SECTIONS].sort()).toEqual(
      Object.keys(configSchema.shape)
        .filter((k) => !fixed.includes(k) && k !== "notify") // by hand in loge.yaml
        .sort(),
    );
  });

  it("keeps the number of daily backups, which only loge.yaml sets, when a page saves", async () => {
    const { Desired } = await import("../src/panel/desired.ts");
    const { Store } = await import("../src/secrets.ts");
    const d = mkdtempSync(join(tmpdir(), "loge-desired-"));
    writeFileSync(join(d, "loge.yaml"), "version: 1\nstorage: { media: /m, downloads: /m/dl }\nbackup: { keep: 14 }\n");
    const desired = new Desired(d, new Store(d));
    expect(desired.save({ content: ["movies"] })).toEqual({ valid: true });
    expect(desired.current()).toMatchObject({ content: ["movies"], backup: { keep: 14 } });
  });
});

describe("client address", () => {
  const caddy = "172.20.0.5";

  it("trusts X-Forwarded-For only from Loge's Caddy", () => {
    expect(clientAddress("172.20.0.9", "1.2.3.4", [caddy])).toBe("172.20.0.9");
    expect(clientAddress("172.17.0.1", "1.2.3.4", [caddy])).toBe("172.17.0.1");
    expect(clientAddress(caddy, "1.2.3.4, 5.6.7.8", [caddy])).toBe("5.6.7.8");
    expect(clientAddress(`::ffff:${caddy}`, "5.6.7.8", [caddy])).toBe("5.6.7.8");
    expect(clientAddress("::ffff:192.168.1.20", undefined, [caddy])).toBe("192.168.1.20");
  });

  it("uses the socket address when nothing is trusted", () => {
    expect(clientAddress(caddy, "1.2.3.4", [])).toBe(caddy);
    expect(clientAddress("", "1.2.3.4", [])).toBe("unknown");
  });

  it("reads Caddy's address on the loge network, cached, and none while Caddy is down", async () => {
    let calls = 0;
    let running = true;
    const docker = {
      inspect: async () => {
        calls++;
        return {
          State: { Running: running },
          NetworkSettings: { Networks: { loge: { IPAddress: caddy, GlobalIPv6Address: "" } } },
        };
      },
    } as unknown as Docker;
    const addrs = caddyAddresses(docker, 50);
    expect(await addrs()).toEqual([caddy]);
    expect(await addrs()).toEqual([caddy]);
    expect(calls).toBe(1);
    running = false;
    await new Promise((r) => setTimeout(r, 60));
    expect(await addrs()).toEqual([]);
    const missing = caddyAddresses({ inspect: async () => undefined } as unknown as Docker);
    expect(await missing()).toEqual([]);
    const broken = caddyAddresses({ inspect: async () => Promise.reject(new Error("socket")) } as unknown as Docker);
    expect(await broken()).toEqual([]);
  });
});
