// The Loge login in the player, and who may open a profile without signing in (docs/player.md §2.4, docs/profiles.md).
// Two halves: the player with a fake panel, and the panel's own endpoint with its real account.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { type Config, parseConfig } from "../src/config.ts";
import type { Docker } from "../src/docker.ts";
import { createApp, keepPlayerTold, PLAYER_HEADER } from "../src/panel/server.ts";
import type { SignIn } from "../src/panel/sso.ts";
import type { PlayerSettings } from "../src/player/contracts.ts";
import { Store } from "../src/secrets.ts";
import { PASSWORD_EPOCH, TOKEN as PLAYER_TOKEN, playerBehind } from "../src/wire/player.ts";
import { cookieFrom, harness, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";

process.env.NODE_ENV = "production";

const PANEL = { url: "http://loge-panel.test", epoch: 3 };
const LOGE = { username: "ben", password: "the loge password" };

/** A player whose panel knows LOGE and hands a session over the way the real one does (src/panel/sso.ts). */
function withPanel(
  over: Partial<PlayerSettings> = {},
  o: { answer?: () => Response | Promise<Response>; failureDelayMs?: number; epoch?: () => number } = {},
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
          body: JSON.stringify({ token, userId: USERS.ben.id, deviceId: "panel-device-0001", loge: o.epoch?.() ?? 3 }),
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

  it("while the panel lets nobody try that name, nothing is counted and Jellyfin is not asked", async () => {
    const limited = () => new Response("{}", { status: 429, headers: { "Retry-After": "1200" } });
    const { h, login, byName } = withPanel({}, { answer: limited });
    const seen = new Set<string>();
    for (let i = 0; i < 6; i++)
      for (const name of ["ben", "nobody"]) {
        const res = await login(name, LOGE.password);
        seen.add(`${res.status} ${res.headers.get("retry-after")} ${await res.text()}`);
      }
    expect([...seen]).toHaveLength(1);
    expect([...seen][0]).toMatch(/^429 1200 .*loge-login-unavailable/);
    expect(byName()).toEqual([]);
    expect(h.jf.calls.some((c) => c.body.includes(LOGE.password))).toBe(false);
    // a PIN has nothing to do with it, and the six above did not use up anyone's tries
    expect((await login("ben", "4711")).status).toBe(401);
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

describe("a new Loge password", () => {
  const code = async (h: ReturnType<typeof harness>, loge: number | null) => {
    const token = `quickconnect-token-${loge}-${h.jf.tokens.size}`;
    h.jf.tokens.set(token, USERS.ben.id);
    const res = await h.internal("/internal/handoff", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ token, userId: USERS.ben.id, deviceId: "panel-device-0001", loge }),
    });
    return { token, code: ((await res.json()) as { code: string }).code };
  };
  const me = async (h: ReturnType<typeof harness>, cookie: string) => (await h.get("/api/auth/me", cookie)).status;

  it("ends a one-time code from before it", async () => {
    const h = harness({ loge: PANEL });
    const old = await code(h, 3);
    h.player.settings.save(testSettings({ loge: { ...PANEL, epoch: 4 } }));
    expect((await h.post("/api/auth/handoff", { code: old.code })).status).toBe(401);
    // the Jellyfin session made for it goes, too
    await vi.waitFor(() => expect(h.jf.tokens.has(old.token)).toBe(false));
    // one that was on its way while the password changed: the panel counted before it checked
    const late = await code(h, 3);
    expect((await h.post("/api/auth/handoff", { code: late.code })).status).toBe(401);
    expect(h.player.settings.current()?.loge?.epoch).toBe(4);
    // what has nothing to do with the password goes on
    expect((await h.post("/api/auth/handoff", { code: (await code(h, null)).code })).status).toBe(200);
  });

  it("reaches a player that missed it with the next sign-in", async () => {
    let epoch = 3;
    const { h, login } = withPanel({}, { epoch: () => epoch });
    const before = cookieFrom(await login(LOGE.username, LOGE.password));
    epoch = 4;
    const after = await login(LOGE.username, LOGE.password);
    expect(after.status).toBe(200);
    expect(await me(h, cookieFrom(after))).toBe(200);
    expect(await me(h, before)).toBe(401);
  });

  it("ends the sessions from before there was a count, with the first change and not earlier", async () => {
    const h = harness({ loge: { ...PANEL, epoch: 0 } });
    const cookie = await h.login("ben");
    const app = await h.login("ada");
    // as an older player sealed it: without the field
    const sealer = h.player.services.sealer()?.for(false);
    if (!sealer) throw new Error("no settings");
    const [name = "", value = ""] = [cookie.slice(0, cookie.indexOf("=")), cookie.slice(cookie.indexOf("=") + 1)];
    const { loge: _, ...session } = sealer.unseal(decodeURIComponent(value)) as Record<string, unknown>;
    const old = `${name}=${sealer.seal(session)}`;
    expect(await me(h, old)).toBe(200);
    h.player.settings.save(testSettings({ loge: PANEL }));
    expect(await me(h, app)).toBe(200);
    expect(await me(h, old)).toBe(401);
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
    // the owner hears of it, until somebody comes with an address of the home network
    const hiddenSeen = async (h: ReturnType<typeof harness>) =>
      (
        (await (await h.internal("/internal/health", { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as {
          hidden: boolean;
        }
      ).hidden;
    const h = harness({ ...base, hiddenIsHome: false }, own);
    expect(await hiddenSeen(h)).toBe(false);
    await via(h, { ...hidden, "X-Real-Ip": "1" }).tiles();
    expect(await hiddenSeen(h)).toBe(false);
    await via(h, hidden).tiles();
    await via(h, { "X-Forwarded-For": "203.0.113.5" }).tiles();
    expect(await hiddenSeen(h)).toBe(true);
    await via(h, { "X-Forwarded-For": "192.168.1.20" }).tiles();
    expect(await hiddenSeen(h)).toBe(false);
    const lan = harness({ ...base, hiddenIsHome: true }, own);
    await via(lan, hidden).tiles();
    expect(await hiddenSeen(lan)).toBe(false);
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
  const player = vi.fn(async (_user: string, _epoch: number) => ({ code: "C".repeat(43) }));
  const signIn = { player } as unknown as SignIn;
  const bearer = "f".repeat(64);
  const right = { username: "Admin", password: "correct horse" };
  let config: Config;
  let store: Store;
  let made: Awaited<ReturnType<typeof createApp>>;
  let file: string;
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
    file = join(d, "loge.yaml");
    writeFileSync(file, stringify(raw));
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
    expect(player).toHaveBeenCalledWith("admin", 0);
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

  it("stops after 200 tries an hour for one name, whatever the player does, and says so", async () => {
    // the hash is slow on purpose; this test is about the count
    const check = vi
      .spyOn(made.auth, "checkLogin")
      .mockImplementation(async (_n, p) => (p === right.password ? "admin" : undefined));
    // any number of tries for other names leaves the Loge user's alone
    for (let i = 0; i < 300; i++) await ask({ username: `n${i}`, password: "wrong password" });
    expect((await ask(right)).status).toBe(200);
    player.mockClear();
    const answers = new Set<string>();
    for (const username of ["someone", "admin"]) {
      for (let i = 0; i < 200; i++)
        await ask({ username: i % 2 ? username : ` ${username.toUpperCase()}`, password: "x" });
      check.mockClear();
      const r = await ask({ ...right, username });
      expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(3000);
      answers.add(`${r.status} ${await r.text()}`);
      expect(check).not.toHaveBeenCalled();
    }
    // the same for every name
    expect([...answers]).toEqual(['429 {"error":"too many tries"}']);
    expect(player).not.toHaveBeenCalled();
    // and one name's end is not another's: the login for apps of everybody else goes on
    expect((await ask({ username: "nobody else", password: "x" })).status).toBe(200);
    // no number of made-up names makes the panel forget the Loge user's tries
    for (let i = 0; i < 10_001; i++) await ask({ username: `made-up-${i}`, password: "x" });
    expect((await ask(right)).status).toBe(429);
  }, 30_000);

  it("counts before it checks, so a code is never newer than the password it was made for", async () => {
    vi.spyOn(made.auth, "checkLogin").mockImplementation(async () => {
      made.auth.passwordChanged();
      return "admin";
    });
    await ask(right);
    expect(player).toHaveBeenCalledWith("admin", 0);
  });

  it("goes on telling a player that did not hear of the new password", async () => {
    vi.useFakeTimers();
    try {
      let up = false;
      const tell = vi.fn(async () => {
        if (up) store.set("player.passwordEpoch", store.get<number>(PASSWORD_EPOCH));
        return up;
      });
      const stop = keepPlayerTold("/nowhere", store, () => config, tell, 1000);
      await vi.advanceTimersByTimeAsync(3000);
      expect(tell).not.toHaveBeenCalled();
      made.auth.passwordChanged();
      await vi.advanceTimersByTimeAsync(3000);
      expect(tell).toHaveBeenCalledTimes(3);
      up = true;
      await vi.advanceTimersByTimeAsync(5000);
      expect(tell).toHaveBeenCalledTimes(4);
      stop();
    } finally {
      vi.useRealTimers();
    }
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
    const change = (currentPassword: string, newPassword: string) =>
      made.app.request("/api/auth/change-password", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ currentPassword, newPassword, revokeOtherSessions: true }),
      });
    expect((await change("not this one", "a better password")).status).toBe(400);
    expect(at()).toBe(2);
    // there is no player to talk to here: the page must not claim that it signed anybody out
    const missed = await change(password, "a better password");
    expect(missed.status).toBe(200);
    expect(missed.headers.get(PLAYER_HEADER)).toBe("waiting");
    expect(at()).toBe(3);
    expect(playerBehind(store)).toBe(true);
    // and with the player switched off there is nothing to say about it
    writeFileSync(file, stringify({ ...raw, plugins: ["core"] }));
    auth.Cookie = missed.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    auth["X-Loge-Token"] = missed.headers.get("x-loge-token") ?? "";
    const quiet = await change("a better password", "an even better one");
    expect(quiet.status).toBe(200);
    expect(quiet.headers.get(PLAYER_HEADER)).toBeNull();
    expect(at()).toBe(4);
  });
});
