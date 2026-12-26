// What the controller makes of Jellyfin's activity log (src/wire/history.ts), against a small Jellyfin on this machine and
// the real player behind it. The answers are shaped as Jellyfin 12.2 gives them. Invented people and titles.
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import type { Ctx } from "../src/ctx.ts";
import { jobs } from "../src/plugins/index.ts";
import { playOf, spans, sync } from "../src/wire/history.ts";
import { harness, hex, TOKEN } from "./fakes/jellyfin.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const [ANNA, BEN] = ["a".repeat(32), "b".repeat(32)];
const [SINTEL, EPISODE, SPRING, TRAILER] = [hex(1), hex(2), hex(3), hex(4)];
const LENGTH = 90 * MIN;

const closing: (() => void)[] = [];
afterEach(() => {
  for (const close of closing.splice(0)) close();
});

interface Known {
  Played?: boolean;
  PlaybackPositionTicks?: number;
  LastPlayedDate?: string;
}

async function setup(now = Date.now()) {
  const h = harness();
  const log: Record<string, unknown>[] = [];
  const data: Record<string, Known> = {};
  const asked: URL[] = [];
  const state = { users: [ANNA, BEN], down: false, gone: new Set<string>() };
  const items: Record<string, Record<string, unknown>> = {
    [SINTEL]: { Type: "Movie", Name: "Sintel", ProductionYear: 2010 },
    [SPRING]: { Type: "Movie", Name: "Spring", ProductionYear: 2019 },
    [EPISODE]: { Type: "Episode", Name: "Pilot", SeriesName: "Pioneer One", ParentIndexNumber: 1, IndexNumber: 1 },
    [TRAILER]: { Type: "Trailer", Name: "A trailer" },
  };
  const item = (id: string, user: string) => ({
    ...{ Id: id, RunTimeTicks: LENGTH * 10_000, ...items[id] },
    UserData: { Played: false, PlaybackPositionTicks: 0, ...data[`${user}:${id}`] },
  });
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    asked.push(url);
    const q = url.searchParams;
    const send = (v: unknown, code = 200) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(v));
    };
    if (state.down) return send({}, 503);
    if (url.pathname === "/Users") return send(state.users.map((Id) => ({ Id, Name: Id === ANNA ? "Anna" : "Ben" })));
    if (url.pathname === "/System/ActivityLog/Entries") {
      const min = Date.parse(q.get("minDate") ?? "1970-01-01");
      const found = log.filter((e) => Date.parse(String(e.Date)) >= min).reverse();
      const at = Number(q.get("startIndex"));
      return send({ Items: found.slice(at, at + Number(q.get("limit"))) });
    }
    const user = q.get("userId") ?? "";
    const there = (id: string) => !!items[id] && !state.gone.has(id);
    if (url.pathname === "/Items" && q.has("ids"))
      return send({
        Items: (q.get("ids") ?? "")
          .split(",")
          .filter(there)
          .map((id) => item(id, user)),
      });
    if (url.pathname === "/Items") {
      const played = q.get("filters") === "IsPlayed";
      const all = Object.keys(items)
        .filter(there)
        .map((id) => item(id, user));
      return send({ Items: all.filter((x) => (played ? x.UserData.Played : x.UserData.PlaybackPositionTicks > 0)) });
    }
    const one = /^\/Items\/([0-9a-f]{32})$/.exec(url.pathname)?.[1];
    if (one && there(one)) return send(item(one, user));
    return send({}, url.pathname === "/Auth/Keys" || url.pathname === "/System/Info" ? 200 : 404);
  }).listen(0, "127.0.0.1");
  const inner = serve({ fetch: h.player.internal.fetch, port: 0, hostname: "127.0.0.1" });
  closing.push(
    () => server.close(),
    () => inner.close(),
  );
  await Promise.all([server, inner].map((x) => x.listening || once(x, "listening")));
  const portOf = (s: { address(): unknown }) => (s.address() as AddressInfo).port;
  const ctx = {
    url: () => `http://127.0.0.1:${portOf(server)}`,
    native: { playerInternal: `http://127.0.0.1:${portOf(inner)}` },
    secrets: { has: () => true, get: (k: string) => (k === "player.token" ? TOKEN : "jellyfin-key") },
  } as unknown as Ctx;
  let id = 0;
  const entry = (Type: string, ItemId: string, UserId: string, at: number) =>
    log.push({ Id: ++id, Type, ItemId, UserId, Date: new Date(at).toISOString() });
  // the player's clock in the tests is another one than this machine's
  h.advance(now - h.now());
  return {
    ...{ h, log, data, asked, state, ctx, entry },
    /** minutes before now */
    played: (item: string, user: string, from: number, to: number | null, known: Known = {}) => {
      entry("VideoPlayback", item, user, now - from * MIN);
      if (to !== null) entry("VideoPlaybackStopped", item, user, now - to * MIN);
      data[`${user}:${item}`] = { LastPlayedDate: new Date(now - (to ?? from) * MIN).toISOString(), ...known };
    },
    views: () =>
      h.player.services.history.page(null, null, 1000).views.map((v) => ({
        who: v.person.name,
        what: v.title.name,
        from: v.start === null ? null : Math.round((now - v.start) / MIN),
        exact: v.exact,
        finished: v.finished,
        progress: v.progress,
      })),
  };
}

describe("Jellyfin's log in the player's history", () => {
  it("has every playback of every app with its time, and how far the last one got", async () => {
    const s = await setup();
    s.played(SINTEL, ANNA, 3000, 2920);
    s.played(SINTEL, ANNA, 300, 260, { PlaybackPositionTicks: LENGTH * 10_000 * 0.4 });
    s.played(EPISODE, BEN, 200, 110, { Played: true });
    s.played(SPRING, BEN, 100, 99.5, { Played: false });
    s.played(TRAILER, BEN, 90, 80);
    s.entry("SessionStarted", "", ANNA, Date.now());
    await sync(s.ctx);
    expect(s.views()).toEqual([
      { who: "Ben", what: "Pilot", from: 200, exact: true, finished: true, progress: null },
      { who: "Anna", what: "Sintel", from: 300, exact: true, finished: false, progress: 0.4 },
      // nobody knows any more how that one ended
      { who: "Anna", what: "Sintel", from: 3000, exact: true, finished: null, progress: null },
    ]);
  });

  it("asks only for what is new, and changes nothing the second time", async () => {
    const s = await setup();
    s.played(SINTEL, ANNA, 300, 260);
    await sync(s.ctx);
    const before = s.views();
    s.asked.length = 0;
    expect(await sync(s.ctx)).toMatchObject({ status: "ok" });
    expect(s.views()).toEqual(before);
    const min = s.asked.find((u) => u.searchParams.has("minDate"))?.searchParams.get("minDate") ?? "";
    expect(Date.now() - Date.parse(min)).toBeLessThan(2 * DAY);
    expect(s.asked.some((u) => u.searchParams.has("filters"))).toBe(false);
    s.played(SPRING, ANNA, 60, 20);
    await sync(s.ctx);
    expect(s.views().map((v) => v.what)).toEqual(["Spring", "Sintel"]);
  });

  it("an app that vanished: over at the last word Jellyfin had of it, and not before it is over", async () => {
    const s = await setup();
    s.played(SINTEL, ANNA, 60, null, { LastPlayedDate: new Date(Date.now() - 5 * MIN).toISOString() });
    await sync(s.ctx);
    expect(s.views()).toEqual([]);
    s.data[`${ANNA}:${SINTEL}`] = {
      LastPlayedDate: new Date(Date.now() - 20 * MIN).toISOString(),
      PlaybackPositionTicks: LENGTH * 10_000 * 0.45,
    };
    await sync(s.ctx);
    expect(s.views()).toMatchObject([{ from: 60, finished: false, progress: 0.45 }]);
  });

  it("the first time also what is older than the log, and says that its time is not known", async () => {
    const s = await setup();
    const old = (days: number) => new Date(Date.now() - days * DAY).toISOString();
    s.data[`${ANNA}:${SINTEL}`] = { Played: true, LastPlayedDate: old(90) };
    s.data[`${ANNA}:${SPRING}`] = { Played: true };
    s.data[`${BEN}:${SPRING}`] = { PlaybackPositionTicks: LENGTH * 10_000 * 0.5, LastPlayedDate: old(40) };
    s.data[`${BEN}:${SINTEL}`] = { Played: true, LastPlayedDate: old(800) };
    s.played(EPISODE, ANNA, 200, 110, { Played: true });
    await sync(s.ctx);
    expect(s.views()).toEqual([
      { who: "Anna", what: "Pilot", from: 200, exact: true, finished: true, progress: null },
      { who: "Ben", what: "Spring", from: (40 * DAY) / MIN, exact: false, finished: false, progress: 0.5 },
      { who: "Anna", what: "Sintel", from: (90 * DAY) / MIN, exact: false, finished: true, progress: null },
      { who: "Anna", what: "Spring", from: null, exact: false, finished: true, progress: null },
    ]);
  });

  it("reads a long log to its end, and brings many playbacks in parts", async () => {
    const s = await setup();
    for (let i = 0; i < 120; i++) s.played(i % 2 ? SINTEL : SPRING, ANNA, 20_000 - i * 150, 20_000 - i * 150 - 60);
    for (let i = 0; i < 900; i++) s.entry("SessionStarted", "", ANNA, Date.now());
    await sync(s.ctx);
    expect(s.views()).toHaveLength(120);
  });

  it("begins again when it breaks off", async () => {
    const s = await setup();
    s.played(SINTEL, ANNA, 300, 260);
    s.state.down = true;
    await expect(sync(s.ctx)).rejects.toThrow();
    expect(s.h.player.services.history.until).toBeNull();
    s.state.down = false;
    s.state.gone.add(SINTEL); // deleted in the meantime: nobody knows its name
    s.played(SPRING, ANNA, 200, 150);
    await sync(s.ctx);
    expect(s.views().map((v) => v.what)).toEqual(["Spring"]);
  });

  it("runs every few minutes, on Loge Desktop as well", () => {
    const config = parseConfig({
      ...{ version: 1, storage: { media: "/srv/media", downloads: "/srv/media/downloads" } },
      ...{ admin: { passwordFile: "/x" }, plugins: ["core", "player"] },
    });
    expect(jobs(config).find((j) => j.id === "watch-history")).toMatchObject({ everyMinutes: 5 });
  });
});

describe("how a playback ended", () => {
  const at = (min: number) => new Date(min * MIN).toISOString();
  const log = (...xs: [string, number][]) =>
    xs.map(([Type, min], i) => ({ Id: i, Type, ItemId: SINTEL, UserId: ANNA, Date: at(min) }));
  const film = (known: Known) => ({
    Id: SINTEL,
    Type: "Movie",
    Name: "Sintel",
    RunTimeTicks: LENGTH * 10_000,
    UserData: known,
  });
  const only = (xs: ReturnType<typeof spans>) => xs[0] as (typeof xs)[0];

  it("a start that is followed by another start says too little; a stop alone nothing", () => {
    expect(
      spans(
        log(["VideoPlaybackStopped", 5], ["VideoPlayback", 10], ["VideoPlayback", 20], ["VideoPlaybackStopped", 50]),
      ),
    ).toEqual([{ userId: ANNA, itemId: SINTEL, start: 20 * MIN, end: 50 * MIN, last: true }]);
  });

  it("seen once before and only begun this time is not watched to the end", () => {
    const begun = only(spans(log(["VideoPlayback", 10], ["VideoPlaybackStopped", 13])));
    expect(playOf(begun, film({ Played: true, LastPlayedDate: at(13) }), DAY)?.finished).toBeNull();
    const whole = only(spans(log(["VideoPlayback", 10], ["VideoPlaybackStopped", 95])));
    expect(playOf(whole, film({ Played: true, LastPlayedDate: at(95) }), DAY)?.finished).toBe(true);
    // marked as watched the next morning: that says nothing about the evening
    expect(playOf(whole, film({ Played: true, LastPlayedDate: at(600) }), DAY)?.finished).toBeNull();
  });

  it("marked as watched long after the app vanished is no playback", () => {
    const open = only(spans(log(["VideoPlayback", 10])));
    expect(playOf(open, film({ Played: true, LastPlayedDate: at(2000) }), 3 * DAY)).toBeNull();
  });
});
