// The watch history in the player (src/player/history.ts): whose anybody gets to see, one entry for one evening although
// it is told twice, and what stays after deleting. Invented people and titles.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type HistoryPlay,
  type HistoryPush,
  HistorySchema,
  type HistoryTitle,
  PublicConfigSchema,
} from "../src/player/contracts.ts";
import { KEEP_MS, MAX_VIEWS, WatchHistory } from "../src/player/history.ts";
import { harness, hex, IDS, ORIGIN, TOKEN, USERS } from "./fakes/jellyfin.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = 1_800_000_000_000;
const [ADA, BEN] = [USERS.ada.id, USERS.ben.id];
const ALL = [USERS.ada, USERS.ben].map(({ id, name }) => ({ id, name }));

const film = (name: string): HistoryTitle => ({
  ...{ kind: "Movie", name, year: 2001 },
  ...{ seriesName: null, season: null, episode: null },
});
/** `from` and `to`: minutes before now. */
const play = (from: number, to: number, over: Partial<HistoryPlay> = {}): HistoryPlay => ({
  ...{ userId: ADA, itemId: IDS.film, title: film("Invented Film") },
  ...{ start: NOW - from * MIN, end: NOW - to * MIN, exact: true, finished: null, progress: null },
  ...over,
});

type H = ReturnType<typeof harness>;
const internal = (h: H, body?: unknown, token = TOKEN) =>
  h.internal("/internal/history", {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
const push = async (h: H, plays: HistoryPlay[], over: Partial<HistoryPush> = {}) =>
  expect((await internal(h, { users: ALL, plays, until: null, ...over })).status).toBe(200);
const read = async (h: H, cookie: string, query = "") => {
  const res = await h.get(`/api/history${query}`, cookie);
  expect(res.status).toBe(200);
  return HistorySchema.parse(await res.json());
};
const clear = (h: H, cookie: string, headers: Record<string, string> = { Origin: ORIGIN }) =>
  h.request("/api/history", {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Cookie: cookie, ...headers },
    body: "{}",
  });

describe("whose history", () => {
  const both = async () => {
    const h = harness();
    await push(h, [
      play(100, 10),
      play(300, 200, { userId: BEN, itemId: IDS.streamFilm, title: film("Streamed Film") }),
    ]);
    return { h, ada: await h.login("ada"), ben: await h.login("ben") };
  };

  it("nobody signed out, and nobody without the controller's token on the internal side", async () => {
    const { h } = await both();
    expect((await h.get("/api/history")).status).toBe(401);
    expect((await clear(h, "")).status).toBe(401);
    expect((await internal(h, undefined, "x".repeat(40))).status).toBe(401);
    expect((await h.get("/internal/history")).status).toBe(404);
    expect(PublicConfigSchema.parse(await (await h.get("/api/config")).json()).history).toBe(true);
  });

  it("a member gets their own only, however they ask", async () => {
    const { h, ada } = await both();
    const own = await read(h, ada);
    expect(own.entries.map((e) => [e.person, e.item.name])).toEqual([[{ id: ADA, name: "ada" }, "Invented Film"]]);
    // not even who else there is
    expect(own.people).toEqual([]);
    expect(JSON.stringify(own)).not.toMatch(/ben|Streamed/);
    expect(await read(h, ada, `?user=${ADA}`)).toEqual(own);
    const other = await h.get(`/api/history?user=${BEN}`, ada);
    expect(other.status).toBe(403);
    expect(await other.json()).toEqual({ error: "forbidden", detail: "household" });
    for (const user of [BEN.toUpperCase(), "", "*", `${ADA},${BEN}`])
      expect((await h.get(`/api/history?user=${encodeURIComponent(user)}`, ada)).status).toBe(400);
    // the first one counts, so a second name does not slip through
    expect((await read(h, ada, `?user=${ADA}&user=${BEN}`)).entries).toHaveLength(1);
    // the page of somebody else's list opens nothing of it
    expect((await read(h, ada, `?before=${NOW}.${"f".repeat(16)}`)).entries.every((e) => e.person.id === ADA)).toBe(
      true,
    );
  });

  it("an administrator gets the household, or one person", async () => {
    const { h, ben } = await both();
    const everybody = await read(h, ben);
    expect(everybody.entries.map((e) => e.person.name)).toEqual(["ada", "ben"]);
    expect(everybody.people).toEqual([
      { id: ADA, name: "ada" },
      { id: BEN, name: "ben" },
    ]);
    const one = await read(h, ben, `?user=${ADA}`);
    expect(one.entries.map((e) => e.person.name)).toEqual(["ada"]);
    expect(one.people).toHaveLength(2);
    expect((await read(h, ben, `?user=${hex(9)}`)).entries).toEqual([]);
  });

  it("who is no administrator any more is back to their own within five minutes", async () => {
    const { h, ben } = await both();
    h.jf.state.policy = { IsAdministrator: false };
    h.advance(6 * MIN);
    expect((await read(h, ben)).entries.map((e) => e.person.name)).toEqual(["ben"]);
    expect((await h.get(`/api/history?user=${ADA}`, ben)).status).toBe(403);
  });

  it("everybody deletes their own, also an administrator, and only from Loge's own pages", async () => {
    const { h, ada, ben } = await both();
    expect((await clear(h, ben, { Origin: "http://elsewhere.test" })).status).toBe(403);
    expect((await clear(h, ben)).status).toBe(200);
    expect((await read(h, ben)).entries.map((e) => e.person.name)).toEqual(["ada"]);
    expect((await clear(h, ada)).status).toBe(200);
    expect((await read(h, ben)).entries).toEqual([]);
    // Jellyfin's log still has it, and tells it again
    await push(h, [play(100, 10)]);
    await h.restart();
    await push(h, [play(100, 10)]);
    expect((await read(h, ben)).entries).toEqual([]);
    h.advance(HOUR);
    await push(h, [play(-5, -50)]);
    expect((await read(h, ada)).entries).toHaveLength(1);
  });

  it("takes a full part with the longest names", async () => {
    const { h, ben } = await both();
    const long = "名".repeat(300);
    const title = { ...film(long), kind: "Episode" as const, seriesName: long, season: 1, episode: 1 };
    await push(
      h,
      Array.from({ length: 50 }, (_, i) =>
        play(1000 + i * 10, 995 + i * 10, { itemId: hex(0x800 + i), title: { ...title, episode: i } }),
      ),
    );
    expect((await read(h, ben)).entries).toHaveLength(40);
  });

  it("covers and links are what the one who asks may see; the name stays", async () => {
    const { h, ada } = await both();
    expect((await read(h, ada)).entries[0]?.item).toMatchObject({
      id: IDS.film,
      poster: `/jf/Items/${IDS.film}/Images/Primary?tag=tagprimary1`,
    });
    // its library is not shared with them any more: Jellyfin's `Ids` gives it out all the same
    h.jf.state.hidden.add(`ada:${IDS.film}`);
    h.advance(6 * MIN); // a yes holds for five minutes, as for playing
    expect((await read(h, ada)).entries[0]?.item).toMatchObject({ id: null, poster: null, name: "Invented Film" });
    h.jf.setDown(true);
    expect((await h.get("/api/history", ada)).status).toBe(502);
  });
});

describe("what the player hears itself", () => {
  const PS = "c".repeat(32);
  const FULL = 54_000_000_000; // 90 min
  const setup = async (name: "ada" | "ben" = "ada") => {
    const h = harness();
    const cookie = await h.login(name);
    const open = () =>
      h.post(
        `/api/items/${IDS.film}/play`,
        { mediaSourceId: IDS.source, subtitleIndex: -1, profile: {}, maxBitrate: 1_000_000 },
        cookie,
      );
    const report = async (event: string, positionTicks: number, over = {}, by = cookie) => {
      const body = {
        ...{
          event,
          positionTicks: Math.round(positionTicks),
          mediaSourceId: IDS.source,
          playSessionId: PS,
          isPaused: false,
        },
        ...{ method: "DirectPlay", audioIndex: 1, subtitleIndex: -1, ...over },
      };
      expect((await h.post(`/api/items/${IDS.film}/progress`, body, by)).status).toBe(200);
    };
    const watch = async (minutes: number, to: number, over = {}) => {
      await open();
      await report("start", 0, over);
      h.advance(minutes * MIN);
      await report("stop", to * FULL, over);
    };
    return { h, cookie, report, watch };
  };

  it("is there at once, with its beginning, its end and its name", async () => {
    const { h, cookie, watch } = await setup();
    await watch(85, 0.95);
    expect((await read(h, cookie)).entries).toMatchObject([
      {
        ...{ at: NOW, timeKnown: true, finished: true, progress: null, person: { id: ADA, name: "ada" } },
        item: { id: IDS.film, kind: "Movie", name: "Invented Film", year: 2001 },
      },
    ]);
  });

  it("a wrong tap does not count, nor what Jellyfin is not told", async () => {
    const { h, cookie, watch } = await setup();
    await watch(1, 0.01);
    await watch(30, 0.3, { silent: true });
    expect((await read(h, cookie)).entries).toEqual([]);
  });

  it("another quality, a pause and going on later the same evening are one entry; the next day is another", async () => {
    const { h, cookie, watch } = await setup();
    await watch(20, 0.2);
    await watch(1, 0.22);
    h.advance(2 * HOUR);
    await watch(30, 0.5);
    expect((await read(h, cookie)).entries).toMatchObject([{ at: NOW, finished: false, progress: 0.5 }]);
    h.advance(20 * HOUR);
    await watch(40, 0.95);
    expect((await read(h, cookie)).entries.map((e) => e.finished)).toEqual([true, false]);
    // and once more right away
    await watch(80, 0.95);
    expect((await read(h, cookie)).entries).toHaveLength(3);
  });

  it("Jellyfin's log tells the same playback again: still one entry, and nothing is written for it", async () => {
    const { h, cookie, watch } = await setup();
    await watch(50, 0.55);
    // its clock is some seconds off, and it does not know how far
    const told = play(0, -50, { start: NOW + 4_000, end: NOW + 50 * MIN + 4_000 });
    await push(h, [told]);
    const [e, ...more] = (await read(h, cookie)).entries;
    expect(more).toEqual([]);
    expect(e).toMatchObject({ at: NOW, finished: false });
    expect(e?.progress).toBeCloseTo(0.55);
    const file = join(h.dir, "history.json");
    const before = readFileSync(file, "utf8");
    writeFileSync(file, `${before} `);
    await push(h, [told]);
    expect(readFileSync(file, "utf8")).toBe(`${before} `);
  });

  it("somebody else signs in from another tab meanwhile: nothing of the film is theirs, and its encoder ends", async () => {
    const { h, cookie, watch, report } = await setup();
    await watch(0, 0);
    const device = h.jf.calls.findLast((c) => c.path === "/Videos/ActiveEncodings")?.query.get("deviceId");
    const ben = await h.login("ben");
    for (const restarted of [false, true]) {
      await h.post(
        `/api/items/${IDS.film}/play`,
        { mediaSourceId: IDS.source, subtitleIndex: -1, profile: {}, maxBitrate: 1_000_000 },
        cookie,
      );
      // what it was opened as is forgotten then: the next report tells
      if (restarted) await h.restart();
      await report("start", 0, { method: "Transcode" });
      const before = h.jf.calls.length;
      h.advance(40 * MIN);
      await report("progress", 0.4 * FULL, { method: "Transcode" }, ben);
      await report("stop", 0.5 * FULL, { method: "Transcode" }, ben);
      const told = h.jf.calls.slice(before).filter((c) => c.method !== "GET");
      expect(told.map((c) => `${c.method} ${c.path}`)).toEqual(["DELETE /Videos/ActiveEncodings"]);
      expect(Object.fromEntries(told[0]?.query ?? [])).toMatchObject({ deviceId: device, playSessionId: PS });
      expect((await read(h, ben)).entries).toEqual([]);
      expect([...h.player.services.lastPlayed.accounts()]).toEqual([ADA]);
      expect(h.player.services.playing.blocks(false)).toBe(false);
    }
    // what an app brings from the way is whose it says, whoever opened something under that name
    await report("stop", 0.6 * FULL, { at: h.now() - 5 * HOUR }, ben);
    expect((await read(h, ben)).entries.map((e) => e.person.name)).toEqual(["ben"]);
  });

  it("watched on the way and reported later: at the time it was watched, also when the position is out of date", async () => {
    const { h, cookie, report } = await setup();
    h.jf.state.lastPlayed = new Date(NOW - HOUR).toISOString();
    await report("stop", 0.6 * FULL, { at: NOW - 5 * HOUR });
    await report("stop", 0.6 * FULL, { at: NOW - 5 * HOUR });
    await report("stop", 0.0001 * FULL, { at: NOW - 30 * HOUR });
    expect((await read(h, cookie)).entries).toMatchObject([{ at: NOW - 5 * HOUR, finished: false, progress: 0.6 }]);
  });
});

describe("the list", () => {
  const store = (dir = mkdtempSync(join(tmpdir(), "loge-history-"))) => {
    const errors: string[] = [];
    const clock = { now: NOW };
    const history = new WatchHistory(
      dir,
      () => clock.now,
      (e) => errors.push(e),
    );
    const take = (...plays: HistoryPlay[]) => history.take({ users: ALL, plays, until: null });
    return { dir, errors, clock, history, take, views: () => history.page(null, null, 1e6).views };
  };
  const other = (n: number, from: number, to = from - 5, over: Partial<HistoryPlay> = {}) =>
    play(from, to, { itemId: hex(0x9000 + n), title: film(`Film ${n}`), ...over });

  it("comes in pages, newest first, without a gap or a double, also for the same moment and for no date", () => {
    const s = store();
    const many = Array.from({ length: 95 }, (_, i) => other(i, 1000 - Math.floor(i / 3) * 10));
    const undated = [1, 2, 3].map((n) => other(500 + n, 0, 0, { exact: false, start: null, end: null }));
    for (let i = 0; i < many.length; i += 50) s.take(...many.slice(i, i + 50));
    s.take(...undated);
    const got: { id: string; start: number | null }[] = [];
    let next: string | null = null;
    do {
      const page = s.history.page(null, next, 7);
      got.push(...page.views);
      next = page.next;
    } while (next);
    expect(got).toHaveLength(98);
    expect(new Set(got.map((v) => v.id)).size).toBe(98);
    expect(got.map((v) => v.start ?? 0)).toEqual(got.map((v) => v.start ?? 0).sort((a, b) => b - a));
    expect(got.slice(-3).every((v) => v.start === null)).toBe(true);
    // rubbish as a mark begins at the front
    expect(s.history.page(null, "../../etc", 7).views[0]?.id).toBe(got[0]?.id);
  });

  it("an old entry without a time gives way to one with a time", () => {
    const s = store();
    s.take(other(1, 100, 10));
    s.take(other(1, 5, 5, { exact: false, finished: true }), other(2, 5000, 5000, { exact: false, finished: true }));
    s.take(other(2, 5000, 5000, { exact: false, finished: true }));
    expect(s.views().map((v) => [v.title.name, v.exact])).toEqual([
      ["Film 1", true],
      ["Film 2", false],
    ]);
  });

  it("the time of a playback replaces the entry that did not know it yet", () => {
    const s = store();
    s.take(other(1, 40, 40, { exact: false, finished: false, progress: 0.3 }));
    s.take(other(1, 90, 30, { finished: false, progress: 0.6 }));
    expect(s.views()).toMatchObject([{ exact: true, start: NOW - 90 * MIN, progress: 0.6 }]);
  });

  it("knows a film again whose stream became a file", () => {
    const s = store();
    s.take(other(1, 100, 60));
    s.take({ ...other(1, 100, 60), itemId: hex(0xabc) });
    expect(s.views()).toHaveLength(1);
  });

  it("parts told in the wrong order make one evening; a wrong tap before it does not", () => {
    const s = store();
    s.take(other(1, 60, 10, { finished: true }), other(1, 100, 70, { finished: false, progress: 0.4 }));
    s.take(other(1, 180, 179));
    expect(s.views()).toMatchObject([{ start: NOW - 100 * MIN, end: NOW - 10 * MIN, finished: true }]);
  });

  it("keeps a year, and not more than so many", () => {
    const s = store();
    s.take(other(1, KEEP_MS / MIN + 10), other(2, KEEP_MS / MIN - 60));
    s.take(other(3, 0, 0, { exact: false, start: null, end: null }));
    expect(s.views().map((v) => v.title.name)).toEqual(["Film 2", "Film 3"]);
    s.clock.now += 2 * DAY;
    s.take(other(4, 10));
    expect(s.views().map((v) => v.title.name)).toEqual(["Film 4", "Film 3"]);
    s.clock.now += KEEP_MS;
    s.take(other(5, -KEEP_MS / MIN));
    expect(s.views().map((v) => v.title.name)).toEqual(["Film 5"]);

    const big = store();
    const views = Array.from({ length: MAX_VIEWS + 5 }, (_, i) => ({
      ...other(i, i + 10),
      ...{ id: i.toString(16).padStart(16, "0"), added: NOW },
    }));
    const file = { version: 1, until: 1, users: {}, cleared: {}, views };
    writeFileSync(join(big.dir, "history.json"), JSON.stringify(file));
    big.take(other(99_999, 5, 0));
    expect(big.views()).toHaveLength(MAX_VIEWS);
    expect(big.views()[0]?.title.name).toBe("Film 99999");
  });

  it("an account that is gone takes its history with it; no accounts at all is no answer", () => {
    const s = store();
    s.take(other(1, 100), other(2, 50, 40, { userId: BEN }));
    s.history.take({ users: [], plays: [], until: null });
    expect(s.views()).toHaveLength(2);
    s.history.take({ users: [{ id: BEN, name: "benjamin" }], plays: [], until: 5 });
    // one list alone decides nothing (gone-accounts.ts)
    expect(s.views()).toHaveLength(2);
    expect([...s.history.accounts()].sort()).toEqual([ADA, BEN].sort());
    s.history.forget(new Set([ADA]));
    expect(s.views().map((v) => v.person.name)).toEqual(["benjamin"]);
    // over a restart, too
    const again = store(s.dir);
    expect(again.views().map((v) => v.person.name)).toEqual(["benjamin"]);
    expect(again.history.until).toBe(5);
  });

  it("survives a broken entry, and a broken file", () => {
    const s = store();
    s.take(other(1, 100), other(2, 50));
    const path = join(s.dir, "history.json");
    const file = JSON.parse(readFileSync(path, "utf8"));
    file.views[0].start = "yesterday";
    writeFileSync(path, JSON.stringify(file));
    expect(
      store(s.dir)
        .views()
        .map((v) => v.title.name),
    ).toEqual(["Film 2"]);
    writeFileSync(path, "{");
    const broken = store(s.dir);
    expect(broken.history.until).toBeNull();
    broken.take(other(3, 20));
    expect(store(s.dir).views()).toHaveLength(1);
  });

  it("does not say deleted when it could not be written", () => {
    const s = store();
    s.take(other(1, 100));
    const lost = store(join(s.dir, "history.json")); // a file where the folder should be
    lost.take(other(1, 100));
    expect(lost.errors.length).toBeGreaterThan(0);
    expect(() => lost.history.clear(ADA)).toThrow();
    expect(lost.views()).toHaveLength(1);
  });
});
