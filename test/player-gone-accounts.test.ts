// What the player keeps for an account that Jellyfin does not have any more (src/player/gone-accounts.ts), through the
// list the controller brings, as it is used.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { WatchHistory } from "../src/player/history.ts";
import { harness, hex, IDS, TOKEN, USERS } from "./fakes/jellyfin.ts";

type Harness = ReturnType<typeof harness>;
const STORES = ["history.json", "last-played.json", "search-history.json", "devices.json", "downloads/downloads.json"];
const ADA = USERS.ada.id;
const BEN = USERS.ben.id;

/** One message of the controller; a long history needs several. */
async function push(h: Harness, users: string[], until: number | null = h.now()) {
  const res = await h.internal("/internal/history", {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ users: users.map((id) => ({ id, name: `name ${id}` })), plays: [], until }),
  });
  expect(res.status).toBe(200);
}

/** The files that still name the account. */
const naming = (h: Harness, id: string) =>
  STORES.filter((f) => existsSync(join(h.dir, f)) && readFileSync(join(h.dir, f), "utf8").includes(id));

/** A film watched on the way, which only the player knows of. */
const watches = (h: Harness, who: "ada" | "ben") =>
  h.player.services.history.watchedOffline(
    USERS[who],
    { Id: IDS.film, Type: "Movie", Name: "Invented Film" } as Parameters<WatchHistory["watchedOffline"]>[1],
    20 * 60 * 10_000_000,
    h.now(),
  );

/** Leaves something of the user in every file. */
async function uses(h: Harness, who: "ada" | "ben") {
  const cookie = await h.login(who);
  const { id, name, password } = USERS[who];
  const { lastPlayed } = h.player.services;
  lastPlayed.opened(`p-${who}`, { Id: IDS.source, RunTimeTicks: 1 } as Parameters<typeof lastPlayed.opened>[1]);
  lastPlayed.reported(id, IDS.film, `p-${who}`, "stop");
  watches(h, who);
  await h.post("/api/search/history", { q: `words of ${who}` }, cookie);
  const app = await h.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client: "app", device: `${who}'s phone`, username: name, password }),
  });
  const { token } = (await app.json()) as { token: string };
  const want = { itemId: IDS.film, mediaSourceId: IDS.source, maxBitrate: null };
  expect((await h.post("/api/downloads", want, cookie)).status).toBe(200);
  expect(naming(h, id)).toEqual(STORES);
  return {
    me: async () => (await h.request("/api/auth/me", { headers: { Authorization: `Bearer ${token}` } })).status,
  };
}

describe("an account that is gone", () => {
  it("leaves nothing behind once two lists in a row do not have it; the others keep theirs", async () => {
    const h = harness();
    const ada = await uses(h, "ada");
    const ben = await uses(h, "ben");
    await push(h, [BEN]);
    expect(naming(h, ADA)).toEqual(STORES);
    await push(h, [BEN]);
    expect(naming(h, ADA)).toEqual([]);
    expect([await ada.me(), await ben.me()]).toEqual([401, 200]);
    expect(naming(h, BEN)).toEqual(STORES);
  });

  it("goes too when it was deleted long ago, before a restart", async () => {
    const h = harness();
    await uses(h, "ada");
    await h.restart();
    await push(h, [BEN]);
    await push(h, [BEN]);
    expect(naming(h, ADA)).toEqual([]);
    await h.restart();
    expect([...h.player.services.lastPlayed.accounts()]).toEqual([]);
  });

  it("no accounts at all is no answer, however often it comes", async () => {
    const h = harness();
    const ada = await uses(h, "ada");
    for (let i = 0; i < 3; i++) await push(h, []);
    // nor does it count as one of the two
    await push(h, [BEN]);
    await push(h, []);
    expect(naming(h, ADA)).toEqual(STORES);
    expect(await ada.me()).toBe(200);
  });

  it("one that was made while a list was on its way keeps what it has watched since", async () => {
    const h = harness();
    watches(h, "ada");
    const watched = () => h.player.services.history.page(USERS.ada.id, null, 10).views.length;
    await push(h, [BEN]); // read before the account was made
    expect(watched()).toBe(1);
    await push(h, [BEN, ADA]);
    await push(h, [BEN, ADA]);
    expect(watched()).toBe(1);
  });

  it("one that is back in the next list was never gone", async () => {
    const h = harness();
    await uses(h, "ada");
    for (const list of [[BEN], [BEN, ADA], [BEN], [BEN, ADA]]) await push(h, list);
    expect(naming(h, ADA)).toEqual(STORES);
  });

  it("the parts of a long history are one list, not several", async () => {
    const h = harness();
    await uses(h, "ada");
    for (let i = 0; i < 3; i++) await push(h, [BEN], null);
    await push(h, [BEN]);
    expect(naming(h, ADA)).toEqual(STORES);
  });

  it("takes a converted file along", async () => {
    const h = harness();
    const cookie = await h.login();
    const want = { itemId: IDS.film, mediaSourceId: IDS.source, maxBitrate: 1_000_000 };
    expect((await h.post("/api/downloads", want, cookie)).status).toBe(200);
    const files = () => readdirSync(join(h.dir, "downloads")).filter((f) => f !== "downloads.json");
    await expect.poll(files, { timeout: 8000 }).toEqual([expect.stringMatching(/\.mp4$/)]);
    await push(h, [hex(0x77)]);
    await push(h, [hex(0x77)]);
    await expect.poll(files).toEqual([]);
  });
});
