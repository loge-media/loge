// The Loge login in the player, and who may open a profile without signing in (docs/player.md §2.4, docs/profiles.md).
// Two halves: the player with a fake panel, and the panel's own endpoint with its real account.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { type Config, parseConfig } from "../src/config.ts";
import type { Docker } from "../src/docker.ts";
import { createApp } from "../src/panel/server.ts";
import type { SignIn } from "../src/panel/sso.ts";
import type { PlayerSettings } from "../src/player/contracts.ts";
import { Store } from "../src/secrets.ts";
import { PASSWORD_EPOCH, TOKEN as PLAYER_TOKEN } from "../src/wire/player.ts";
import { cookieFrom, harness, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";

process.env.NODE_ENV = "production";

const PANEL = { url: "http://loge-panel.test", epoch: 3 };
const LOGE = { username: "ben", password: "the loge password" };

/** A player whose panel knows LOGE and hands a session over the way the real one does (src/panel/sso.ts). */
function withPanel(
  over: Partial<PlayerSettings> = {},
  o: { answer?: () => Response | Promise<Response>; failureDelayMs?: number } = {},
) {
  const asked: { auth: string | null; username: string; password: string }[] = [];
  let n = 0;
  const h = harness(
    { loge: PANEL, ...over },
    {
      ...(o.failureDelayMs ? { failureDelayMs: o.failureDelayMs } : {}),
      panel: async (req) => {
        const b = (await req.json()) as { username: string; password: string };
        asked.push({ auth: req.headers.get("authorization"), ...b });
        if (o.answer) return o.answer();
        if (b.username.trim().toLowerCase() !== LOGE.username || b.password !== LOGE.password)
          return Response.json({ code: null });
        const token = `quickconnect-token-${++n}`;
        h.jf.tokens.set(token, USERS.ben.id);
        const res = await h.internal("/internal/handoff", {
          method: "POST",
          headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify({ token, userId: USERS.ben.id, deviceId: "panel-device-0001", loge: true }),
        });
        return Response.json(await res.json());
      },
    },
  );
  const login = (username: string, password: string, peer = "192.0.2.10") =>
    h.post("/api/auth/login", { username, password }, "", {}, { peer });
  const byName = () => h.jf.calls.filter((c) => c.path === "/Users/AuthenticateByName");
  return { h, asked, login, byName };
}

describe("the Loge login in the player", () => {
  it("signs in through the panel, and Jellyfin never sees the password", async () => {
    const { h, asked, login, byName } = withPanel();
    const res = await login(LOGE.username, LOGE.password);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ userId: USERS.ben.id, name: "ben", isAdmin: true });
    // neither the one-time code nor Jellyfin's token reaches the browser
    expect(text).not.toMatch(/code|token/i);
    expect(asked).toEqual([{ auth: `Bearer ${TOKEN}`, ...LOGE }]);
    expect(byName()).toEqual([]);
    expect(h.jf.calls.some((c) => c.body.includes(LOGE.password))).toBe(false);
    expect(h.log.lines.join("\n")).not.toContain(LOGE.password);
    expect((await h.get("/api/auth/me", cookieFrom(res))).status).toBe(200);
  });

  it("the login for apps of the same name works as before, without a wrong try counted anywhere", async () => {
    const { login } = withPanel();
    // the panel says no first each time; four of those would block the name if they counted
    for (let i = 0; i < 6; i++) expect((await login("ben", USERS.ben.password)).status, String(i)).toBe(200);
  });

  it("counts a wrong password once, though two were asked", async () => {
    const { login, asked, byName } = withPanel();
    for (let i = 0; i < 4; i++) expect((await login("ben", "wrong password")).status, String(i)).toBe(401);
    expect((await login("ben", "wrong password")).status).toBe(429);
    // blocked for both logins, and nobody is asked any more
    expect((await login("ben", LOGE.password)).status).toBe(429);
    expect(asked).toHaveLength(4);
    expect(byName()).toHaveLength(4);
  });

  it("answers the same for the Loge user, an app user and nobody at all", async () => {
    for (const answer of [undefined, () => new Response("down", { status: 500 })]) {
      const { login, asked } = withPanel({}, answer ? { answer } : {});
      const seen = new Set<string>();
      for (const [i, name] of ["ben", "ada", "nobody"].entries()) {
        const res = await login(name, "wrong password", `192.0.2.${20 + i}`);
        seen.add(`${res.status} ${await res.text()}`);
      }
      expect([...seen], String(!!answer)).toHaveLength(1);
      // every name goes the same way, so its time tells nothing either
      expect(asked.map((a) => a.username)).toEqual(["ben", "ada", "nobody"]);
    }
  });

  it("a refusal leaves on a full step of the delay, however long the panel took", async () => {
    const slow = async () => {
      await new Promise((r) => setTimeout(r, 120));
      return Response.json({ code: null });
    };
    const { login } = withPanel({}, { answer: slow, failureDelayMs: 100 });
    const at = performance.now();
    expect((await login("ben", "wrong password")).status).toBe(401);
    // not at 120, which would tell that somebody else was asked first
    expect(performance.now() - at).toBeGreaterThanOrEqual(195);
  });

  it("says when the Loge login could not be checked, and the login for apps still works", async () => {
    const { login } = withPanel({}, { answer: () => new Response("", { status: 404 }) });
    const res = await login("ben", LOGE.password);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: "invalid-credentials", detail: "loge-login-unavailable" });
    expect((await login("ben", USERS.ben.password)).status).toBe(200);
  });

  it("the right Loge password without a session is no wrong password", async () => {
    const { login } = withPanel({}, { answer: () => Response.json({ error: "no Quick Connect" }, { status: 502 }) });
    for (let i = 0; i < 6; i++) {
      const res = await login("ben", LOGE.password);
      expect(res.status, String(i)).toBe(502);
      expect(await res.json()).toMatchObject({ error: "upstream-error", detail: "session" });
    }
    // an adopted Jellyfin without Quick Connect that knows the same name and password lets them in as before
    expect((await login("ben", USERS.ben.password)).status).toBe(200);
  });

  it("a PIN never leaves for the panel", async () => {
    const { login, asked } = withPanel();
    await login("ada", "4711");
    await login("ada", "123456789");
    expect(asked).toEqual([]);
  });

  it("guesses count while Jellyfin is down, because the panel did answer", async () => {
    const { h, login } = withPanel();
    h.jf.setDown(true);
    for (let i = 0; i < 4; i++) expect((await login("ben", "wrong password")).status, String(i)).toBe(502);
    expect((await login("ben", LOGE.password)).status).toBe(429);
  });

  it("a new Loge password ends the sessions made with the old one, and no others", async () => {
    const { h, login } = withPanel();
    const withLoge = cookieFrom(await login(LOGE.username, LOGE.password));
    const withApps = cookieFrom(await login("ben", USERS.ben.password));
    expect((await h.get("/api/auth/me", withLoge)).status).toBe(200);
    const token = [...h.jf.tokens.keys()].find((t) => t.startsWith("quickconnect"));
    h.player.settings.save(testSettings({ loge: { ...PANEL, epoch: 4 } }));
    expect((await h.get("/api/auth/me", withLoge)).status).toBe(401);
    expect((await h.get("/api/auth/me", withApps)).status).toBe(200);
    // and the Jellyfin session behind it
    await vi.waitFor(() => expect(h.jf.tokens.has(token ?? "")).toBe(false));
  });
});

describe("profiles without a password", () => {
  const profile = (over: Partial<PlayerSettings["profiles"][number]> = {}) => ({
    userId: USERS.ada.id,
    name: "ada",
    lock: "open" as const,
    requests: true,
    keep: true,
    ...over,
  });
  const CADDY = "172.18.0.9";
  const base = { profiles: [profile()], trustedProxies: [CADDY] };
  /** As Tailscale Serve and Loge's Caddy pass a visitor of the tailnet on. */
  const TAILNET = { "X-Forwarded-For": "100.101.1.1", "Tailscale-User-Login": "dora@example.org" };
  const via = (h: ReturnType<typeof harness>, headers: Record<string, string>, peer = CADDY) => ({
    tiles: async () =>
      ((await (await h.request("/api/profiles", { headers }, { peer })).json()) as { profiles: unknown[] }).profiles
        .length,
    login: async () =>
      h.post(
        "/api/auth/login",
        { username: "ada", password: USERS.ada.password },
        "",
        { ...headers, "X-Forwarded-Proto": "http" },
        { peer },
      ),
  });

  it("never: no tiles, not even at home, and one without a PIN does not open", async () => {
    const h = harness({ ...base, openProfiles: "never" });
    const home = via(h, { "X-Forwarded-For": "192.168.1.20" });
    expect(await home.tiles()).toBe(0);
    expect((await home.login()).status).toBe(401);
    // a PIN is a password somebody types, so it still works at home
    const pin = harness({ ...base, profiles: [profile({ lock: "pin" })], openProfiles: "never" });
    expect((await via(pin, { "X-Forwarded-For": "192.168.1.20" }).login()).status).toBe(200);
    expect((await via(pin, { "X-Forwarded-For": "203.0.113.5" }).login()).status).toBe(401);
  });

  it("over Tailscale only when the owner says so", async () => {
    const off = via(harness({ ...base, openProfiles: "home" }), TAILNET);
    expect(await off.tiles()).toBe(0);
    expect((await off.login()).status).toBe(401);
    const on = via(harness({ ...base, openProfiles: "tailnet" }), TAILNET);
    expect(await on.tiles()).toBe(1);
    expect((await on.login()).status).toBe(200);
  });

  it("over Tailscale only for a person Serve knows, on Loge's own way in", async () => {
    const h = harness({ ...base, openProfiles: "tailnet" });
    // Funnel and tagged machines have no user, and some providers give their customers the same addresses
    expect(await via(h, { "X-Forwarded-For": "100.101.1.1" }).tiles()).toBe(0);
    // the header alone proves nothing
    expect(await via(h, { ...TAILNET, "X-Forwarded-For": "203.0.113.5" }).tiles()).toBe(0);
    expect(await via(h, { "Tailscale-User-Login": "dora@example.org" }, "100.101.1.1").tiles()).toBe(0);
    expect(await via(h, TAILNET, "192.168.1.20").tiles()).toBe(0);
  });

  it("Jellyfin does not get the tailnet address of such a visitor, which it would refuse; of anyone else it does", async () => {
    const h = harness({ ...base, openProfiles: "tailnet" });
    const xff = () =>
      h.jf.calls.findLast((c) => c.path === "/Users/AuthenticateByName")?.headers.get("x-forwarded-for");
    await via(h, TAILNET).login();
    expect(xff()).toBeNull();
    await via(h, { "X-Forwarded-For": "192.168.1.20" }).login();
    expect(xff()).toBe("192.168.1.20");
    const strong = harness({ ...base, profiles: [profile({ lock: "password" })], openProfiles: "tailnet" });
    await via(strong, TAILNET).login();
    expect(
      strong.jf.calls.findLast((c) => c.path === "/Users/AuthenticateByName")?.headers.get("x-forwarded-for"),
    ).toBe("100.101.1.1");
  });

  it("not behind a proxy or tunnel Loge does not know", async () => {
    const h = harness({ ...base, openProfiles: "tailnet" });
    const at = { "X-Forwarded-For": "192.168.1.20" };
    expect(await via(h, at).tiles()).toBe(1);
    for (const name of ["X-Loge-Proxied", "True-Client-Ip", "Cf-Connecting-Ip", "X-Real-Ip", "Forwarded"])
      expect(await via(h, { ...at, [name]: "1" }).tiles(), name).toBe(0);
  });

  it("an address of Docker's own counts as home only where nothing is reachable from outside", async () => {
    const own = { ownNetworks: ["172.18.0.0/16"] };
    const hidden = { "X-Forwarded-For": "172.18.0.1" };
    expect(await via(harness({ ...base, hiddenIsHome: false }, own), hidden).tiles()).toBe(0);
    expect((await via(harness({ ...base, hiddenIsHome: false }, own), hidden).login()).status).toBe(401);
    expect(await via(harness({ ...base, hiddenIsHome: true }, own), hidden).tiles()).toBe(1);
    // another private network is somebody's home network
    expect(await via(harness({ ...base, hiddenIsHome: false }, own), { "X-Forwarded-For": "172.20.1.5" }).tiles()).toBe(
      1,
    );
  });
});

describe("the panel's side", () => {
  const raw = {
    version: 1,
    storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
    mode: "download",
    plugins: ["core", "player"],
    admin: { user: "admin" },
  };
  const fakeDocker = { listContainers: async () => [], inspect: async () => undefined } as unknown as Docker;
  const player = vi.fn(async (_user: string) => ({ code: "C".repeat(43) }));
  const signIn = { player } as unknown as SignIn;
  const bearer = "f".repeat(64);
  const right = { username: "Admin", password: "correct horse" };
  let config: Config;
  let store: Store;
  let made: Awaited<ReturnType<typeof createApp>>;
  const ask = (body: unknown, token: string | null = bearer) =>
    made.app.request("/api/player/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });

  beforeAll(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  beforeEach(async () => {
    const d = mkdtempSync(join(tmpdir(), "loge-player-login-"));
    writeFileSync(join(d, "loge.yaml"), stringify(raw));
    config = parseConfig(raw);
    store = new Store(d);
    store.setSecret(PLAYER_TOKEN, bearer);
    made = await createApp(d, fakeDocker, {
      fromCaddy: async () => true,
      panelPort: async () => 8080,
      signIn,
      config: () => config,
    });
    await made.auth.createAdmin("admin", "correct horse", new Headers({ Host: "nas:8080" }));
  });
  afterEach(() => {
    player.mockReset();
    player.mockImplementation(async () => ({ code: "C".repeat(43) }));
  });

  it("answers the player alone", async () => {
    expect((await ask(right, null)).status).toBe(401);
    expect((await ask(right, "e".repeat(64))).status).toBe(401);
    expect(player).not.toHaveBeenCalled();
    config = parseConfig({ ...raw, plugins: ["core"] });
    expect((await ask(right)).status).toBe(404);
  });

  it("gives a one-time code for the Loge login, and nothing else for anything else", async () => {
    const ok = await ask(right);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ code: "C".repeat(43) });
    expect(player).toHaveBeenCalledWith("admin");
    player.mockClear();
    const answers = new Set<string>();
    for (const b of [
      { ...right, password: "correct horsf" },
      { ...right, username: "someone" }, // the right password under another name
      { username: "someone", password: "something else" },
    ]) {
      const r = await ask(b);
      answers.add(`${r.status} ${await r.text()}`);
    }
    expect([...answers]).toEqual(['200 {"code":null}']);
    expect(player).not.toHaveBeenCalled();
  });

  it("says that it was right when no session could be made", async () => {
    player.mockRejectedValueOnce(new Error("Jellyfin is down"));
    expect((await ask(right)).status).toBe(502);
  });

  it("stops after 200 tries an hour, whatever the player does", async () => {
    // the hash is slow on purpose; this test is about the count
    vi.spyOn(made.auth, "checkLogin").mockImplementation(async (_n, p) => (p === right.password ? "admin" : undefined));
    for (let i = 0; i < 200; i++) await ask({ username: `n${i}`, password: "wrong password" });
    expect(await (await ask(right)).json()).toEqual({ code: null });
    expect(player).not.toHaveBeenCalled();
  });

  it("a new Loge password raises the count the player compares, from the page and from the command line", async () => {
    const at = () => store.get<number>(PASSWORD_EPOCH) ?? 0;
    expect(at()).toBe(0);
    await made.auth.resetPassword();
    expect(at()).toBe(1);
    const h = { Host: "nas:8080", Origin: "http://nas:8080", "Content-Type": "application/json" };
    const { password = "" } = (await made.auth.resetPassword()) ?? {};
    const signed = await made.app.request("/api/auth/sign-in/username", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ username: "admin", password }),
    });
    const auth = {
      ...h,
      Cookie: signed.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
      "X-Loge-Token": signed.headers.get("x-loge-token") ?? "",
    };
    const change = (currentPassword: string) =>
      made.app.request("/api/auth/change-password", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ currentPassword, newPassword: "a better password", revokeOtherSessions: true }),
      });
    // the player plugin off: this test has no container to talk to
    config = parseConfig({ ...raw, plugins: ["core"] });
    expect((await change("not this one")).status).toBe(400);
    expect(at()).toBe(2);
    expect((await change(password)).status).toBe(200);
    expect(at()).toBe(3);
  });
});
