// Loge's apps at the player (docs/player.md §2.4.1): signing in for a token, what the token opens, and every way it ends.
import { getEventListeners } from "node:events";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AppDevices, appTokenOf, MAX_DEVICES } from "../src/player/app-devices.ts";
import {
  API_VERSION,
  type AppSignIn,
  AppSignInSchema,
  type Devices,
  HealthSchema,
  MIN_CLIENT_API,
  PlayResponseSchema,
} from "../src/player/contracts.ts";
import { createLogger, scrubSecrets } from "../src/player/log.ts";
import { serverId } from "../src/player/server-id.ts";
import { SESSION_MAX_AGE_MS } from "../src/player/session.ts";
import { MAX_TICKETS, TICKET_AFTER_STOP_MS, TICKET_MAX_MS, Tickets } from "../src/player/tickets.ts";
import { harness, IDS, ORIGIN, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";

type Harness = ReturnType<typeof harness>;
const HOME = { peer: "192.168.1.20" };
const AWAY = { peer: "203.0.113.5" };
const MINUTES = 60_000;
const DAY = 24 * 60 * MINUTES;
const PHONE = { client: "app", device: "Dora's phone" };
const ADA = { username: "ada", password: USERS.ada.password };
const PROFILE = { userId: USERS.ada.id, name: "ada", lock: "pin" as const, requests: true, keep: true };

/** A request as an app sends it: JSON, no cookie, no Origin, no Sec-Fetch-Site. */
const send = (
  h: Harness,
  path: string,
  o: { method?: string; body?: unknown; token?: string; headers?: Record<string, string>; peer?: string } = {},
) => {
  const method = o.method ?? (o.body === undefined ? "GET" : "POST");
  const read = method === "GET" || method === "HEAD";
  return h.request(
    path,
    {
      method,
      headers: {
        ...(read ? {} : { "Content-Type": "application/json" }),
        ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
        ...o.headers,
      },
      ...(read ? {} : { body: JSON.stringify(o.body ?? {}) }),
    },
    { peer: o.peer ?? HOME.peer },
  );
};

async function signIn(h: Harness, who: { username: string; password: string } = ADA, device = PHONE.device) {
  const res = await send(h, "/api/auth/login", { body: { client: "app", device, ...who } });
  if (res.status !== 200) throw new Error(`sign-in failed: ${res.status} ${await res.text()}`);
  return AppSignInSchema.parse(await res.json());
}
const me = async (h: Harness, token: string, peer = HOME.peer) =>
  (await send(h, "/api/auth/me", { token, peer })).status;
const devices = async (h: Harness, token: string) =>
  ((await (await send(h, "/api/auth/devices", { token })).json()) as Devices).devices;
const fileOf = (h: Harness) => join(h.dir, "devices.json");
const loggedOut = (h: Harness) => h.jf.calls.filter((c) => c.path === "/Sessions/Logout").length;

describe("signing an app in", () => {
  it("answers with a token of the player's own, and no cookie", async () => {
    const h = harness();
    const res = await send(h, "/api/auth/login", { body: { ...PHONE, ...ADA } });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual([]);
    const text = await res.text();
    const got = JSON.parse(text) as AppSignIn;
    expect(got.token).toMatch(/^loge_app_[A-Za-z0-9_-]{43}$/);
    expect(got.device).toMatchObject({ name: "Dora's phone", current: true });
    expect(got.me).toMatchObject({ userId: USERS.ada.id, name: "ada", isAdmin: false });
    // Jellyfin's own token stays here, in the answer to this and to every other request
    const [jellyfin] = [...h.jf.tokens.keys()];
    expect(jellyfin).toBeTruthy();
    expect(text).not.toContain(jellyfin);
    expect(await (await send(h, "/api/auth/me", { token: got.token })).text()).not.toContain(jellyfin);
    // Jellyfin's list of devices shows the name too
    expect(h.jf.calls.find((c) => c.path === "/Users/AuthenticateByName")?.headers.get("authorization")).toContain(
      encodeURIComponent("Dora's phone").slice(0, 4),
    );
  });

  it("opens a profile's tile, with a PIN and without one", async () => {
    const pin = harness({ profiles: [PROFILE] });
    expect(await (await send(pin, "/api/profiles")).json()).toEqual({ profiles: [{ name: "ada", ask: true }] });
    const wrong = await send(pin, "/api/auth/login", { body: { ...PHONE, username: "ada", password: "0000" } });
    expect(wrong.status).toBe(401);
    expect(await me(pin, (await signIn(pin)).token)).toBe(200);
    // the same rule about home as on the page
    const away = await send(pin, "/api/auth/login", { body: { ...PHONE, ...ADA }, peer: AWAY.peer });
    expect(away.status).toBe(401);
  });

  it("takes the Loge login and the panel's one-time code", async () => {
    const h: Harness = harness(
      { loge: { url: "http://loge-panel.test", epoch: 3 } },
      { panel: async () => Response.json({ code: await code(h) }) },
    );
    const got = await signIn(h, { username: "ben", password: "the loge password" });
    expect(got.me).toMatchObject({ userId: USERS.ben.id, isAdmin: true });
    expect(await me(h, got.token)).toBe(200);

    const one = await code(h);
    const res = await send(h, "/api/auth/handoff", { body: { ...PHONE, code: one } });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await me(h, AppSignInSchema.parse(await res.json()).token)).toBe(200);
    expect((await send(h, "/api/auth/handoff", { body: { ...PHONE, code: one } })).status).toBe(401);
  });

  it("a web page cannot use this way in", async () => {
    const h = harness();
    const login = (headers: Record<string, string>, app = true) =>
      send(h, "/api/auth/login", { body: { ...(app ? PHONE : {}), ...ADA }, headers });
    for (const [name, value] of [
      ["Origin", "http://evil.example"],
      ["Origin", "null"],
      ["Sec-Fetch-Site", "cross-site"],
      ["Sec-Fetch-Site", "none"],
    ] as const)
      expect((await login({ [name]: value })).status, `${name}: ${value}`).toBe(403);
    // a token makes no difference here, real or made up: nobody has looked at it yet
    for (const token of ["loge_app_x", (await signIn(h)).token]) {
      const res = await send(h, "/api/auth/login", {
        body: { ...PHONE, ...ADA },
        token,
        headers: { Origin: "http://evil.example" },
      });
      expect(res.status).toBe(403);
      for (const path of ["/api/auth/login", "/api/auth/handoff"]) {
        const none = await send(h, path, { body: { ...ADA, code: "c".repeat(43) }, token });
        expect(none.status, path).toBe(403);
        expect(none.headers.getSetCookie()).toEqual([]);
      }
      expect((await send(h, "/api/auth/login", { body: { ...PHONE, ...ADA }, token })).status).toBe(200);
    }
    // neither header and not an app: as before
    const plain = await login({}, false);
    expect(plain.status).toBe(403);
    expect(plain.headers.getSetCookie()).toEqual([]);
    expect((await send(h, "/api/auth/handoff", { body: { code: "c".repeat(43) } })).status).toBe(403);
    // and only these two paths: a write with nothing but a cookie still needs the page's origin
    const cookie = await h.login("ada");
    for (const path of ["/api/auth/logout", `/api/items/${IDS.film}/favorite`])
      expect((await send(h, path, { body: { on: true }, headers: { Cookie: cookie } })).status, path).toBe(403);
    expect((await h.get("/api/auth/me", cookie)).status).toBe(200);
  });

  it("shares the limit for wrong passwords with the page", async () => {
    const h = harness();
    for (let i = 0; i < 2; i++) {
      const body = { username: "ada", password: "wrong" };
      expect((await send(h, "/api/auth/login", { body: { ...PHONE, ...body } })).status).toBe(401);
      expect((await h.post("/api/auth/login", body, "", {}, HOME)).status).toBe(401);
    }
    expect((await send(h, "/api/auth/login", { body: { ...PHONE, ...ADA } })).status).toBe(429);
    expect((await h.post("/api/auth/login", ADA, "", {}, HOME)).status).toBe(429);
  });

  it("goes on while its name is blocked from outside, and a code from the panel still signs in", async () => {
    const h = harness();
    const { token } = await signIn(h, { username: "ben", password: USERS.ben.password });
    for (let i = 0; i < 4; i++) {
      const body = { ...PHONE, username: "ben", password: "wrong" };
      expect((await send(h, "/api/auth/login", { body, peer: `203.0.113.${10 + i}` })).status).toBe(401);
    }
    const right = { ...PHONE, username: "ben", password: USERS.ben.password };
    // the token makes no difference to a sign-in with a password: whoever has it does not get more tries
    expect((await send(h, "/api/auth/login", { body: right, token, peer: AWAY.peer })).status).toBe(429);
    expect(await me(h, token, AWAY.peer)).toBe(200);
    const one = await send(h, "/api/auth/handoff", { body: { ...PHONE, code: await code(h) }, peer: AWAY.peer });
    expect(one.status).toBe(200);
  });

  it("takes the name people gave their phone, without what nobody sees in it", async () => {
    const h = harness();
    for (const [device, name] of [
      ["Familie \u{1f468}\u200d\u{1f469}\u200d\u{1f467}", "Familie \u{1f468}\u200d\u{1f469}\u200d\u{1f467}"],
      ["گوشی می\u200cخواهم", "گوشی می\u200cخواهم"],
      ["  Dora's\u00a0phone\n", "Dora's phone"],
      ["a\n\u2028b", "a b"],
      ["a\u202eb\u0000\u200e\ud800c", "abc"],
      [`${"x".repeat(64)}\u202e`, "x".repeat(64)],
    ] as const) {
      const got = await signIn(h, ADA, device);
      expect(got.device.name, JSON.stringify(device)).toBe(name);
      expect(h.jf.calls.at(-1)?.headers.get("authorization")).toContain(`Device="${encodeURIComponent(name)}"`);
      expect(await me(h, got.token)).toBe(200);
    }
    for (const device of ["", " ", "x".repeat(65), "\u202e\n", "\u200d"]) {
      const res = await send(h, "/api/auth/login", { body: { client: "app", device, ...ADA } });
      expect(res.status, JSON.stringify(device)).toBe(400);
      expect(await res.json()).toEqual({ error: "bad-request", detail: "device" });
    }
    const res = await send(h, "/api/auth/login", { body: { client: "app", ...ADA } });
    expect(((await res.json()) as AppSignIn).device.name).toBe("Loge app");
  });
});

/** A code as the panel gets one (sso.ts). */
let n = 0;
async function code(h: Harness): Promise<string> {
  const token = `quickconnect-token-${++n}`;
  h.jf.tokens.set(token, USERS.ben.id);
  const res = await h.internal("/internal/handoff", {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ token, userId: USERS.ben.id, deviceId: "panel-device-0001", loge: 3 }),
  });
  return ((await res.json()) as { code: string }).code;
}

describe("what the token opens", () => {
  it("reads, writes and films, without an origin and without a cookie", async () => {
    const h = harness();
    const { token } = await signIn(h);
    expect((await send(h, "/api/home", { token })).status).toBe(200);
    expect((await send(h, `/api/items/${IDS.film}/favorite`, { token, body: { on: true } })).status).toBe(200);
    expect(h.jf.state.favorite.has(IDS.film)).toBe(true);
    const film = await send(h, `/jf/Videos/${IDS.film}/stream.mkv?static=true&mediaSourceId=${IDS.source}`, { token });
    expect(film.status).toBe(200);
    // our token goes no further than the player
    expect(h.jf.calls.some((c) => JSON.stringify([...c.headers]).includes(token) || c.body.includes(token))).toBe(
      false,
    );
    expect((await send(h, "/api/home")).status).toBe(401);
  });

  it("a bad token does not fall back to the cookie", async () => {
    const h = harness();
    const cookie = await h.login("ada");
    const bad = `loge_app_${"x".repeat(43)}`;
    for (const token of [bad, "loge_app_"]) {
      const res = await send(h, "/api/auth/me", { token, headers: { Cookie: cookie } });
      expect(res.status, token).toBe(401);
      // and the browser keeps its own sign-in
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    const write = await send(h, "/api/auth/logout", { token: bad, body: {}, headers: { Cookie: cookie } });
    expect(write.status).toBe(401);
    expect((await h.get("/api/auth/me", cookie)).status).toBe(200);
  });

  it("leaves a proxy's own Authorization alone: the cookie counts as before", async () => {
    const h = harness();
    const cookie = await h.login("ada");
    for (const Authorization of ["Basic ZG9yYTpzZWNyZXQ=", "Bearer something-else"]) {
      const res = await h.request("/api/auth/me", { headers: { Cookie: cookie, Authorization } });
      expect(res.status, Authorization).toBe(200);
      // but it is no way around the rule for writes
      const write = await send(h, "/api/auth/logout", { body: {}, headers: { Cookie: cookie, Authorization } });
      expect(write.status, Authorization).toBe(403);
    }
    expect(appTokenOf("bearer loge_app_abc")).toBe("loge_app_abc");
    expect(appTokenOf(undefined)).toBeNull();
  });

  it("a profile with a PIN waits outside the home and goes on at home", async () => {
    const h = harness({ profiles: [PROFILE] });
    const { token } = await signIn(h);
    h.advance(6 * MINUTES);
    const asked = h.jf.calls.length;
    for (const path of ["/api/auth/me", `/jf/Items/${IDS.film}/Images/Primary`]) {
      const res = await send(h, path, { token, peer: AWAY.peer });
      expect(res.status, path).toBe(403);
      expect(await res.json(), path).toMatchObject({ error: "forbidden", detail: "home-only" });
    }
    // Jellyfin was not asked: its no would have ended the sign-in
    expect(h.jf.calls).toHaveLength(asked);
    expect(await me(h, token)).toBe(200);
    // with a real password it works from everywhere
    h.player.settings.save(testSettings({ profiles: [{ ...PROFILE, lock: "password" }] }));
    expect(await me(h, token, AWAY.peer)).toBe(200);
  });
});

describe("the address of a film", () => {
  const VERSION = { profile: {}, maxBitrate: 60_000_000, subtitleIndex: -1 };
  const play = async (h: Harness, token: string, film: string = IDS.film, source: string = IDS.source) => {
    const res = await send(h, `/api/items/${film}/play`, { token, body: { ...VERSION, mediaSourceId: source } });
    expect(res.status).toBe(200);
    return PlayResponseSchema.parse(await res.json());
  };
  const TICKET = /^\/jf\/t\/([A-Za-z0-9_-]{43})\//;

  it("plays without a header, for the film and its subtitles", async () => {
    const h = harness();
    const { token } = await signIn(h);
    const p = await play(h, token);
    expect(p.url).toMatch(TICKET);
    expect(p.url).not.toContain(token);
    expect(await (await send(h, p.url)).text()).toMatch(/^0123456789/);
    expect((await send(h, p.url, { method: "HEAD" })).status).toBe(200);
    const text = p.subtitles.filter((t) => t.url);
    expect(text).toHaveLength(1);
    expect(await (await send(h, text[0]?.url ?? "")).text()).toMatch(/^WEBVTT/);
    // the browser's stay as they were
    const cookie = await h.login("ada");
    const body = { ...VERSION, mediaSourceId: IDS.source };
    const web = PlayResponseSchema.parse(await (await h.post(`/api/items/${IDS.film}/play`, body, cookie)).json());
    expect([web.url, ...web.subtitles.map((t) => t.url ?? "")].join()).not.toContain("/jf/t/");
    expect((await h.get(web.url)).status).toBe(401);
  });

  it("goes along through the playlists, as a player follows them", async () => {
    const h = harness();
    const { token } = await signIn(h);
    const { url, hls } = await play(h, token, IDS.streamFilm, IDS.streamSource);
    expect(hls).toBe(true);
    const next = (from: string, list: string) => {
      const line = list.split("\n").find((l) => l && !l.startsWith("#")) ?? "";
      const to = new URL(line, `${ORIGIN}${from}`);
      return `${to.pathname}${to.search}`;
    };
    const main = next(url, await (await send(h, url)).text());
    const segment = next(main, await (await send(h, main)).text());
    expect([main, segment].every((a) => TICKET.test(a))).toBe(true);
    expect(await (await send(h, segment)).text()).toBe("SEGMENT");
  });

  it("opens nothing but this version of this title", async () => {
    const h = harness();
    const { token } = await signIn(h);
    const { url } = await play(h, token);
    const base = url.slice(0, TICKET.exec(url)?.[0].length);
    const calls = () => h.jf.calls.length;
    const before = calls();
    for (const path of [
      `Videos/${IDS.streamFilm}/stream.mkv?static=true&mediaSourceId=${IDS.streamSource}`,
      `Videos/${IDS.streamFilm}/stream.mkv?static=true&mediaSourceId=${IDS.source}`,
      `Videos/${IDS.film}/stream.mkv?static=true&mediaSourceId=${IDS.streamSource}`,
      `Videos/${IDS.film}/stream.mkv?mediaSourceId=${IDS.source}&MediaSourceId=${IDS.streamSource}`,
      `Videos/${IDS.film}/stream.mkv?static=true`,
      `Videos/${IDS.film}/${IDS.streamSource}/Subtitles/3/Stream.vtt`,
      `videos/${IDS.film}/master.m3u8`,
      `videos/${IDS.film}/main.m3u8?MediaSourceId=${IDS.streamSource}`,
      `videos/${IDS.film}/hls1/main/0.mp4?runtimeTicks=0`,
      `Items/${IDS.film}/Images/Primary`,
      "api/auth/me",
      `t/${"x".repeat(43)}/Videos/${IDS.film}/stream.mkv?mediaSourceId=${IDS.source}`,
    ])
      expect((await send(h, base + path)).status, path).toBe(404);
    expect(calls()).toBe(before);
    expect((await send(h, url, { method: "POST", body: {} })).status).toBe(405);
    // and it is no token
    expect(await me(h, TICKET.exec(url)?.[1] ?? "")).toBe(401);
  });

  it("no older parameter names another version", async () => {
    const h = harness();
    const { token } = await signIn(h);
    const { url } = await play(h, token);
    for (const more of [`params=;;${IDS.streamSource}`, "%50arams=x", "LiveStreamId=x"]) {
      expect((await send(h, `${url}&${more}`)).status, more).toBe(200);
      expect([...(h.jf.calls.at(-1)?.query.keys() ?? [])].join(), more).not.toMatch(/params|livestreamid/i);
    }
  });

  it("a bad one does not fall back to a cookie or a token", async () => {
    const h = harness();
    const { token } = await signIn(h);
    const cookie = await h.login("ada");
    const { url } = await play(h, token);
    const bad = url.replace(TICKET, `/jf/t/${"x".repeat(43)}/`);
    const res = await send(h, bad, { token, headers: { Cookie: cookie } });
    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await me(h, token)).toBe(200);
  });

  it("ends with the device, and keeps the profile's rule about home", async () => {
    const h = harness({ profiles: [PROFILE] });
    const { token } = await signIn(h);
    const { url } = await play(h, token);
    const away = await send(h, url, { peer: AWAY.peer });
    expect(away.status).toBe(403);
    expect(await away.json()).toMatchObject({ detail: "home-only" });
    expect((await send(h, url)).status).toBe(200);
    await send(h, "/api/auth/logout", { token, body: {} });
    expect((await send(h, url)).status).toBe(401);
    // and with the session secret, like the device's own sign-in
    const again = await signIn(h);
    const other = await play(h, again.token);
    expect((await send(h, other.url)).status).toBe(200);
    h.player.settings.save(testSettings({ profiles: [PROFILE], session: { secret: "n".repeat(48) } }));
    expect((await send(h, other.url)).status).toBe(401);
  });

  it("one device's end of a film is not another's", () => {
    let now = 0;
    const tickets = new Tickets(() => now);
    const film = { itemId: IDS.film, sourceId: IDS.source, playSessionId: "the same" };
    const [mine, theirs] = [tickets.issue({ app: "mine", ...film }), tickets.issue({ app: "theirs", ...film })];
    tickets.stop("mine", "the same");
    now += TICKET_AFTER_STOP_MS + 1;
    expect(tickets.use(mine)).toBeNull();
    expect(tickets.use(theirs)).not.toBeNull();
  });

  it("lasts a day at most, however much it is used", () => {
    let now = 0;
    const tickets = new Tickets(() => now);
    const film = { app: "mine", itemId: IDS.film, sourceId: IDS.source, playSessionId: "p" };
    const ticket = tickets.issue(film);
    while (now + 50 * MINUTES < TICKET_MAX_MS) {
      now += 50 * MINUTES;
      tickets.keep("mine", "p");
      expect(tickets.use(ticket), String(now)).not.toBeNull();
    }
    now = TICKET_MAX_MS;
    expect(tickets.use(ticket)).toBeNull();
    expect(TICKET_MAX_MS).toBe(DAY);
  });

  it("never outlives the device it was made for", async () => {
    const h = harness();
    const { token, device } = await signIn(h);
    await me(h, token);
    // tickets do not count as use of the device, so one that was made late must not go on after its last day
    h.advance(SESSION_MAX_AGE_MS);
    const ticket = h.player.services.tickets.issue({
      app: device.id,
      itemId: IDS.film,
      sourceId: IDS.source,
      playSessionId: "p",
    });
    const url = `/jf/t/${ticket}/Videos/${IDS.film}/stream.mkv?static=true&mediaSourceId=${IDS.source}`;
    expect((await send(h, url)).status).toBe(200);
    h.advance(1);
    expect((await send(h, url)).status).toBe(401);
    expect(readFileSync(fileOf(h), "utf8")).not.toContain(device.id);
  });

  it("does not start a film for a device that was signed out a moment before", async () => {
    const h = harness();
    const { token } = await signIn(h);
    const { url } = await play(h, token);
    const asked = vi.spyOn(h.player.services.access, "allowed").mockImplementation(async () => {
      await send(h, "/api/auth/logout", { token, body: {} });
      return true;
    });
    expect((await send(h, url)).status).toBe(502);
    expect(asked).toHaveBeenCalledOnce();
    expect(h.jf.calls.filter((c) => /\/stream/.test(c.path))).toEqual([]);
  });

  it("stops a film that runs when the device is signed out", async () => {
    const h = harness();
    const { token } = await signIn(h);
    const { url } = await play(h, token);
    const reader = (await send(h, `${url}&endless=1`)).body?.getReader();
    expect((await reader?.read())?.done).toBe(false);
    const next = reader?.read().then(
      (r) => (r.done ? "ended" : "more"),
      () => "ended",
    );
    await send(h, "/api/auth/logout", { token, body: {} });
    const late = new Promise((r) => setTimeout(() => r("still running"), 1000));
    expect(await Promise.race([next, late])).toBe("ended");
  });

  it("lasts an hour after its last use, and a report from the same device about the same film counts", async () => {
    const h = harness();
    const { token } = await signIn(h);
    const other = await signIn(h, ADA, "Tablet");
    const status = async (url: string) => (await send(h, url)).status;
    const report = async (event: string, playSessionId: string, by = token) => {
      const body = { mediaSourceId: IDS.source, positionTicks: 1, isPaused: false, method: "DirectPlay", event };
      const res = await send(h, `/api/items/${IDS.film}/progress`, {
        token: by,
        body: { ...body, playSessionId, audioIndex: null, subtitleIndex: -1 },
      });
      expect(res.status).toBe(200);
    };
    const used = await play(h, token);
    for (let i = 0; i < 3; i++) {
      h.advance(55 * MINUTES);
      expect(await status(used.url), String(i)).toBe(200);
    }
    h.advance(60 * MINUTES);
    expect(await status(used.url)).toBe(401);

    const { url, playSessionId } = await play(h, token);
    for (const event of ["start", "progress", "progress"]) {
      h.advance(55 * MINUTES);
      await report(event, playSessionId);
    }
    h.advance(55 * MINUTES);
    expect(await status(url)).toBe(200);
    // somebody else's reports, and those about another film, change nothing
    h.advance(55 * MINUTES);
    await report("progress", "d".repeat(32));
    await report("progress", playSessionId, other.token);
    h.advance(6 * MINUTES);
    // and a late one does not bring it back
    await report("progress", playSessionId);
    expect(await status(url)).toBe(401);
  });

  it("lasts a few minutes after the end of the film, whatever is reported then", async () => {
    const h = harness();
    const { token } = await signIn(h);
    const status = async (url: string) => (await send(h, url)).status;
    const { url, playSessionId } = await play(h, token);
    const report = (event: string, id: string) =>
      send(h, `/api/items/${IDS.film}/progress`, {
        token,
        body: {
          ...{ mediaSourceId: IDS.source, positionTicks: 1, isPaused: false, method: "DirectPlay" },
          ...{ event, playSessionId: id, audioIndex: null, subtitleIndex: -1 },
        },
      });
    // the end of something else changes nothing
    await report("stop", "d".repeat(32));
    h.advance(6 * MINUTES);
    expect(await status(url)).toBe(200);
    await report("stop", playSessionId);
    h.advance(4 * MINUTES);
    expect(await status(url)).toBe(200);
    await report("progress", playSessionId);
    h.advance(2 * MINUTES);
    expect(await status(url)).toBe(401);
  });

  it("is in no log, and one device has only so many", async () => {
    const h = harness();
    const { token } = await signIn(h);
    const first = (await play(h, token)).url;
    const ticket = TICKET.exec(first)?.[1] ?? "";
    await send(h, "/api/client-log", {
      token,
      body: { entries: [{ level: "error", message: `failed: ${first}` }] },
    });
    expect(h.log.lines.join("\n")).toContain("/jf/t/***/");
    expect(h.log.lines.join("\n")).not.toContain(ticket);
    for (let i = 0; i < MAX_TICKETS - 1; i++) await play(h, token);
    expect((await send(h, first)).status).toBe(200);
    for (let i = 0; i < MAX_TICKETS; i++) await play(h, token);
    expect((await send(h, first)).status).toBe(401);
  });
});

describe("what is stored", () => {
  it("neither the token nor Jellyfin's, and nothing the session secret alone would open", async () => {
    const h = harness();
    const { token } = await signIn(h);
    const text = readFileSync(fileOf(h), "utf8");
    expect(statSync(fileOf(h)).mode & 0o777).toBe(0o600);
    expect(text).not.toContain(token);
    expect(text).not.toContain(token.slice("loge_app_".length));
    for (const jellyfin of h.jf.tokens.keys()) expect(text).not.toContain(jellyfin);
    const [entry] = (JSON.parse(text) as { devices: { sealed: string }[] }).devices;
    const { createSealer } = await import("../src/player/seal.ts");
    const { secret } = testSettings().session;
    for (const key of [secret, `${secret}\n`])
      expect(createSealer(key, "loge-app").unseal(entry?.sealed ?? "")).toBeNull();
    expect(createSealer(`${secret}\n${token}`, "loge-app").unseal(entry?.sealed ?? "")).toMatchObject({ name: "ada" });
  });

  it("no log line has a token, not even one that somebody else put there", async () => {
    const h = harness();
    const { token } = await signIn(h);
    await send(h, "/api/client-log", {
      token,
      body: { entries: [{ level: "error", message: `failed with ${token}` }] },
    });
    expect(h.log.lines.join("\n")).toContain("failed with loge_app_***");
    await send(h, `/api/items/${token}`, { token });
    await send(h, "/api/auth/logout", { token, body: {} });
    const log = h.log.lines.join("\n");
    expect(log).toContain("login.ok");
    expect(log).not.toContain(token);
    expect(scrubSecrets(`x ${token} y`)).toBe("x loge_app_*** y");
  });

  it("a restart keeps the sign-in, and so does a file that was damaged for everybody else", async () => {
    const h = harness();
    const { token, device } = await signIn(h);
    const again = () =>
      new AppDevices({
        dataDir: h.dir,
        now: h.now,
        secret: () => testSettings().session.secret,
        logger: createLogger({ sink: () => {} }),
      });
    expect(again().find(token)).toMatchObject({ id: device.id, session: { name: "ada" } });
    expect(again().find(`${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`)).toBeNull();
    writeFileSync(fileOf(h), "{ not json");
    expect(again().find(token)).toBeNull();
  });

  it("a new session secret ends every app, like every cookie", async () => {
    const h = harness();
    const { token } = await signIn(h);
    h.player.settings.save(testSettings({ session: { secret: "n".repeat(48) } }));
    expect(await me(h, token)).toBe(401);
  });
});

describe("how a sign-in ends", () => {
  it("in the list, at once, from an app or from the browser", async () => {
    const h = harness();
    const phone = await signIn(h);
    const tablet = await signIn(h, ADA, "Tablet");
    const cookie = await h.login("ada");
    expect((await devices(h, phone.token)).map((d) => [d.name, d.current])).toEqual(
      expect.arrayContaining([
        ["Dora's phone", true],
        ["Tablet", false],
      ]),
    );
    const listed = (await (await h.get("/api/auth/devices", cookie)).json()) as Devices;
    expect(listed.devices.map((d) => d.current)).toEqual([false, false]);
    expect(JSON.stringify(listed)).not.toMatch(/hash|sealed|loge_app_/);

    expect(
      (await send(h, `/api/auth/devices/${tablet.device.id}`, { method: "DELETE", token: phone.token })).status,
    ).toBe(200);
    expect(await me(h, tablet.token)).toBe(401);
    expect((await send(h, `/jf/Items/${IDS.film}/Images/Primary`, { token: tablet.token })).status).toBe(401);
    expect(readFileSync(fileOf(h), "utf8")).not.toContain(tablet.device.id);
    expect(loggedOut(h)).toBe(1);

    const gone = await h.request(`/api/auth/devices/${phone.device.id}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: cookie },
      body: "{}",
    });
    expect(gone.status).toBe(200);
    expect(await me(h, phone.token)).toBe(401);
    expect((await h.get("/api/auth/me", cookie)).status).toBe(200);
  });

  it("nobody sees or ends somebody else's, not even an administrator", async () => {
    const h = harness();
    const ada = await signIn(h);
    const ben = await signIn(h, { username: "ben", password: USERS.ben.password });
    expect((await devices(h, ben.token)).map((d) => d.id)).toEqual([ben.device.id]);
    const path = (id: string) => send(h, `/api/auth/devices/${id}`, { method: "DELETE", token: ben.token });
    const [theirs, unknown] = [await path(ada.device.id), await path("nothing-like-this")];
    expect([theirs.status, unknown.status]).toEqual([404, 404]);
    expect(await theirs.text()).toBe(await unknown.text());
    expect(await me(h, ada.token)).toBe(200);
    expect((await send(h, "/api/auth/devices")).status).toBe(401);
  });

  it("in the middle of a film", async () => {
    const h = harness();
    const phone = await signIn(h);
    const cookie = await h.login("ada");
    const url = `/jf/Videos/${IDS.film}/stream.mkv?static=true&mediaSourceId=${IDS.source}&endless=1`;
    const reader = (await send(h, url, { token: phone.token })).body?.getReader();
    expect((await reader?.read())?.done).toBe(false);
    const next = reader?.read().then(
      (r) => (r.done ? "ended" : "more"),
      () => "ended",
    );
    await h.request(`/api/auth/devices/${phone.device.id}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: cookie },
      body: "{}",
    });
    const late = new Promise((r) => setTimeout(() => r("still running"), 1000));
    expect(await Promise.race([next, late])).toBe("ended");
  });

  it("nothing is left behind of what was loaded before", async () => {
    const found = vi.spyOn(AppDevices.prototype, "find");
    const any = vi.spyOn(AbortSignal, "any");
    try {
      const h = harness();
      const { token } = await signIn(h);
      const load = (path: string, method = "GET") => send(h, path, { token, method });
      const film = `/jf/Videos/${IDS.film}/stream.mkv?static=true&mediaSourceId=${IDS.source}`;
      await (await load(`/jf/Items/${IDS.film}/Images/Primary`)).text();
      await (await load(film)).text();
      await load(film, "HEAD");
      await (await load(`/jf/videos/${IDS.streamFilm}/main.m3u8?MediaSourceId=${IDS.streamSource}`)).text();
      expect((await load(`/jf/videos/${IDS.streamFilm}/master.m3u8?big=3000000`)).status).toBe(502);
      const none = await load(`/jf/Videos/${IDS.film}/${IDS.source}/Subtitles/3/0/Stream.vtt`);
      expect(none.status).toBe(404);
      await none.text();
      const ended = found.mock.results[0]?.value.ended as AbortSignal;
      const held = () => getEventListeners(ended, "abort").length;
      expect(held()).toBe(0);
      // a film that runs is held, until whoever watches goes away
      const res = await load(`${film}&endless=1`);
      expect(held()).toBe(1);
      await res.body?.cancel();
      expect(held()).toBe(0);
      h.jf.setDown(true);
      expect((await load(film)).status).toBe(502);
      expect(held()).toBe(0);
      h.player.settings.save(testSettings({ jellyfin: { url: "http://nowhere.test" } }));
      expect((await load(film)).status).toBe(502);
      expect(held()).toBe(0);
      // the other way to tie signals together never lets go of a long-lived one
      expect(any.mock.calls.flatMap(([signals]) => [...signals])).not.toContain(ended);
    } finally {
      found.mockRestore();
      any.mockRestore();
    }
  });

  it("by signing out, there and in Jellyfin", async () => {
    const h = harness();
    const { token } = await signIn(h);
    expect((await send(h, "/api/auth/logout", { token, body: {} })).status).toBe(200);
    expect(await me(h, token)).toBe(401);
    expect(h.jf.tokens.size).toBe(0);
    expect((JSON.parse(readFileSync(fileOf(h), "utf8")) as { devices: unknown[] }).devices).toEqual([]);
  });

  it("by signing out away from home too, and while Jellyfin refuses the account", async () => {
    const h = harness({ profiles: [PROFILE] });
    const away = await signIn(h);
    h.advance(6 * MINUTES);
    expect(await me(h, away.token, AWAY.peer)).toBe(403);
    expect((await send(h, "/api/auth/logout", { token: away.token, body: {}, peer: AWAY.peer })).status).toBe(200);
    expect(await me(h, away.token)).toBe(401);
    // Jellyfin would refuse an address outside
    const call = h.jf.calls.find((c) => c.path === "/Sessions/Logout");
    expect(call?.headers.get("x-forwarded-for")).toBeNull();
    expect(h.jf.tokens.size).toBe(0);
    // nothing else of the kind: another device can wait until they are home
    const [one, two] = [await signIn(h), await signIn(h, ADA, "Tablet")];
    const path = `/api/auth/devices/${two.device.id}`;
    expect((await send(h, path, { method: "DELETE", token: one.token, peer: AWAY.peer })).status).toBe(403);

    h.jf.state.closed = true;
    h.advance(6 * MINUTES);
    expect(await me(h, one.token)).toBe(403);
    expect((await send(h, "/api/auth/logout", { token: one.token, body: {} })).status).toBe(200);
    h.jf.state.closed = false;
    expect(await me(h, one.token)).toBe(401);
    expect((await send(h, "/api/auth/logout", { token: one.token, body: {} })).status).toBe(401);
  });

  it("not while Jellyfin only refuses the account for now, which opens nothing meanwhile", async () => {
    const h = harness();
    const { token } = await signIn(h);
    const cookie = await h.login("ada");
    const film = `/jf/Videos/${IDS.film}/stream.mkv?static=true&mediaSourceId=${IDS.source}`;
    expect((await send(h, film, { token })).status).toBe(200);
    h.jf.state.closed = true;
    h.advance(6 * MINUTES);
    for (const path of ["/api/auth/me", "/api/home", film, film]) {
      const res = await send(h, path, { token });
      expect(res.status, path).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden", detail: "not-now" });
    }
    // a browser signs in again, as before
    expect((await h.get("/api/auth/me", cookie)).status).toBe(401);
    h.jf.state.closed = false;
    expect(await me(h, token)).toBe(200);
    expect((await h.get("/api/auth/me", cookie)).status).toBe(401);

    // deleted while it was refused: over with the next request
    h.jf.state.closed = true;
    h.advance(6 * MINUTES);
    expect(await me(h, token)).toBe(403);
    h.jf.tokens.clear();
    expect(await me(h, token)).toBe(401);
    expect(readFileSync(fileOf(h), "utf8")).not.toContain("Dora's phone");
  });

  it("a refusal for now ends what the device is loading, and nobody else's film", async () => {
    const h = harness();
    const phone = await signIn(h);
    const tablet = await signIn(h, { username: "ben", password: USERS.ben.password });
    const film = `/jf/Videos/${IDS.film}/stream.mkv?static=true&mediaSourceId=${IDS.source}`;
    const start = async (token: string) => {
      const reader = (await send(h, `${film}&endless=1`, { token })).body?.getReader();
      expect((await reader?.read())?.done).toBe(false);
      const next = reader?.read().then(
        (r) => (r.done ? "ended" : "more"),
        () => "ended",
      );
      return { next };
    };
    const mine = await start(phone.token);
    const theirs = await start(tablet.token);
    const late = () => new Promise((r) => setTimeout(() => r("still running"), 300));
    h.advance(6 * MINUTES);
    h.jf.state.closed = true;
    expect(await me(h, phone.token)).toBe(403);
    expect(await Promise.race([mine.next, late()])).toBe("ended");
    expect(await Promise.race([theirs.next, late()])).toBe("still running");
    // and it plays again afterwards
    h.jf.state.closed = false;
    expect((await send(h, film, { token: phone.token })).status).toBe(200);
  });

  it("a refusal for now holds until Jellyfin says something else", async () => {
    const h = harness();
    const { token } = await signIn(h);
    const film = `/jf/Videos/${IDS.film}/stream.mkv?static=true&mediaSourceId=${IDS.source}`;
    expect((await send(h, film, { token })).status).toBe(200);
    h.jf.state.closed = true;
    h.advance(6 * MINUTES);
    expect(await me(h, token)).toBe(403);
    h.jf.state.closed = false;
    h.jf.state.meDown = true;
    for (const path of [film, "/api/auth/me"]) {
      const res = await send(h, path, { token });
      expect(res.status, path).toBe(403);
      expect(await res.json(), path).toEqual({ error: "forbidden", detail: "not-now" });
    }
    h.jf.state.meDown = false;
    expect(await me(h, token)).toBe(200);
    // after a yes an outage is only an outage again
    h.jf.state.meDown = true;
    h.advance(6 * MINUTES);
    expect(await me(h, token)).toBe(200);
  });

  it("a refusal between two checks arrives as one, and not as a fault of the server", async () => {
    const h = harness();
    const { token } = await signIn(h);
    const cookie = await h.login("ada");
    h.jf.state.closed = true;
    const film = `/jf/Videos/${IDS.film}/stream.mkv?static=true&mediaSourceId=${IDS.source}`;
    expect((await send(h, film, { token })).status).toBe(403);
    for (const res of [await send(h, "/api/home", { token }), await h.get("/api/home", cookie)]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden", detail: "not-now" });
    }
    h.jf.state.closed = false;
    expect((await send(h, "/api/home", { token })).status).toBe(200);
  });

  it("when the account is switched off", async () => {
    const h = harness();
    const { token } = await signIn(h);
    h.jf.state.policy = { IsDisabled: true };
    h.advance(6 * MINUTES);
    expect(await me(h, token)).toBe(401);
    h.jf.state.policy = {};
    expect(await me(h, token)).toBe(401);
  });

  it("with a new Loge password, if it was made with the old one", async () => {
    const loge = { url: "http://loge-panel.test", epoch: 3 };
    const h: Harness = harness(
      { loge },
      {
        panel: async (req) => {
          const { password } = (await req.json()) as { password: string };
          return Response.json({ code: password === "the loge password" ? await code(h) : null });
        },
      },
    );
    const withLoge = await signIn(h, { username: "ben", password: "the loge password" });
    const withApps = await signIn(h, { username: "ben", password: USERS.ben.password });
    h.player.settings.save(testSettings({ loge: { ...loge, epoch: 4 } }));
    expect(await me(h, withLoge.token)).toBe(401);
    expect(await me(h, withApps.token)).toBe(200);
    expect((await devices(h, withApps.token)).map((d) => d.id)).toEqual([withApps.device.id]);
  });

  it("when Jellyfin no longer knows the user, after five minutes at the latest, but not while it is down", async () => {
    const h = harness();
    const { token } = await signIn(h);
    h.jf.setDown(true);
    h.advance(6 * MINUTES);
    expect(await me(h, token)).toBe(200);
    h.jf.setDown(false);
    expect(await me(h, token)).toBe(200);
    // the answer holds for five minutes: not every request asks Jellyfin
    const asked = h.jf.calls.length;
    h.advance(4 * MINUTES);
    expect(await me(h, token)).toBe(200);
    expect(h.jf.calls).toHaveLength(asked);
    // deleted, switched off or a new password: Jellyfin drops the token
    h.jf.tokens.clear();
    h.advance(6 * MINUTES);
    expect(await me(h, token)).toBe(401);
    expect(readFileSync(fileOf(h), "utf8")).not.toContain("Dora's phone");
  });

  it("after 180 days without use, not after 180 days of use", async () => {
    const h = harness();
    const used = await signIn(h);
    const forgotten = await signIn(h, ADA, "Tablet");
    for (let day = 0; day < 190; day += 10) {
      h.advance(10 * DAY);
      expect(await me(h, used.token), `day ${day}`).toBe(200);
    }
    expect(190 * DAY).toBeGreaterThan(SESSION_MAX_AGE_MS);
    expect((await devices(h, used.token)).map((d) => d.name)).toEqual(["Dora's phone"]);
    expect(await me(h, forgotten.token)).toBe(401);
  });

  it("the device unused for longest goes when one person has too many", async () => {
    const h = harness();
    const ben = await signIn(h, { username: "ben", password: USERS.ben.password });
    const first = await signIn(h);
    h.advance(2 * 60 * MINUTES);
    const second = await signIn(h, ADA, "second");
    h.advance(2 * 60 * MINUTES);
    expect(await me(h, first.token)).toBe(200);
    h.advance(2 * 60 * MINUTES);
    for (let i = 2; i < MAX_DEVICES; i++) await signIn(h, ADA, `device ${i}`);
    expect(await me(h, second.token)).toBe(200);
    h.advance(2 * 60 * MINUTES);
    expect(await me(h, second.token)).toBe(200);
    await signIn(h, ADA, "one more");
    expect(await me(h, first.token)).toBe(401);
    expect(await me(h, second.token)).toBe(200);
    expect(await devices(h, second.token)).toHaveLength(MAX_DEVICES);
    // each person has their own number
    expect(await me(h, ben.token)).toBe(200);
  });

  it("also when the list cannot be written, and says so", async () => {
    const h = harness();
    const phone = await signIn(h);
    const tablet = await signIn(h, ADA, "Tablet");
    chmodSync(h.dir, 0o500);
    try {
      const res = await send(h, `/api/auth/devices/${tablet.device.id}`, { method: "DELETE", token: phone.token });
      expect(res.status).toBe(500);
      expect(await me(h, tablet.token)).toBe(401);
      // Jellyfin's session is over as well, so a restart does not bring the device back to life
      await vi.waitFor(() => expect(h.jf.tokens.size).toBe(1));
      // and nobody gets a token that would be gone after a restart
      expect((await send(h, "/api/auth/login", { body: { ...PHONE, ...ADA } })).status).toBe(500);
      expect((await devices(h, phone.token)).map((d) => d.id)).toEqual([phone.device.id]);
    } finally {
      chmodSync(h.dir, 0o700);
    }
  });
});

describe("everybody else", () => {
  it("health says which apps it can talk to", async () => {
    const h = harness();
    const body = HealthSchema.parse(await (await send(h, "/api/health")).json());
    expect(body).toMatchObject({ apiVersion: API_VERSION, minClientApi: MIN_CLIENT_API });
    expect(MIN_CLIENT_API).toBeLessThanOrEqual(API_VERSION);
    // the same at every address and after a restart, and nothing one could sign anything with
    expect(body.serverId).toMatch(/^[0-9a-f]{32}$/);
    const { secret } = testSettings().session;
    expect(serverId(secret)).toBe(body.serverId);
    expect(serverId("n".repeat(48))).not.toBe(body.serverId);
    const empty = await harness(null).request("/api/health");
    expect(empty.status).toBe(503);
    expect(await empty.json()).toMatchObject({ configured: false, serverId: null, minClientApi: MIN_CLIENT_API });
  });

  it("a browser gets its cookie, no token, and is on no list", async () => {
    const h = harness();
    const res = await h.post("/api/auth/login", ADA);
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toHaveLength(1);
    expect(await res.text()).not.toMatch(/token/i);
    expect(existsSync(fileOf(h))).toBe(false);
    const cookie = res.headers.getSetCookie()[0]?.split(";")[0] ?? "";
    expect(await (await h.get("/api/auth/devices", cookie)).json()).toEqual({ devices: [] });
  });
});
