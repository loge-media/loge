// The indexers picked on Sources against a stand-in for Prowlarr that answers as 2.6 does: secrets masked on read, and
// 400 with a list of problems both for a wrong field (named) and for a site it cannot reach (not named).
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { Store } from "../src/secrets.ts";
import { indexers } from "../src/wire/indexers.ts";

type Entry = string | { name: string; fields: Record<string, unknown> };
interface Item {
  id?: number;
  added?: string;
  name: string;
  definitionName: string;
  implementation: string;
  priority: number;
  appProfileId?: number;
  tags: number[];
  fields: { name: string; value?: unknown; privacy?: string; type?: string }[];
}
type Problem = { propertyName: string; errorMessage: string };

const DAY = 24 * 3600_000;
const KEY = "fixture-key-1";
const item = (id: string, more: Partial<Item> = {}): Item => ({
  name: `Site ${id}`,
  definitionName: id,
  implementation: "Cardigann",
  priority: 25,
  tags: [],
  fields: [
    { name: "apiKey", privacy: "apiKey" },
    { name: "sort", value: "date" },
    { name: "note", type: "info", value: "text" },
  ],
  ...more,
});

let list: Item[] = [];
let calls: string[] = [];
let refuse: (i: Item) => Problem[] | undefined = () => undefined;
let delFails = false;
let profiles = [{ id: 1 }];
let clock = 0;
/** how long Prowlarr takes to add one, as it asks the site first; it adds it also when nobody waits any more */
let adding = 0;
let late: Item[] = [];
let ctx: Ctx;

const masked = (i: Item) => ({
  ...i,
  fields: i.fields.map((f) => (f.privacy === "apiKey" && f.value ? { ...f, value: "********" } : f)),
});
const secret = (i: Item | undefined) => i?.fields.find((f) => f.name === "apiKey")?.value;
const find = (id: string) => list.find((i) => i.definitionName === id);
const writes = () => calls.filter((c) => !c.startsWith("GET"));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-01-02T03:04:05Z") });
  vi.spyOn(console, "log").mockImplementation(() => {});
  list = [];
  calls = [];
  refuse = () => undefined;
  delFails = false;
  profiles = [{ id: 1 }];
  adding = 0;
  late = [];
  const limits = new WeakMap<AbortSignal, number>();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const { signal } = new AbortController();
    limits.set(signal, ms);
    return signal;
  });
  const config = parseConfig({
    version: 1,
    storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
    mode: "download",
    plugins: ["core"],
    admin: { passwordFile: "/nonexistent" },
  });
  const store = new Store(mkdtempSync(join(tmpdir(), "loge-indexers-")));
  const secrets = new Secrets(store, config);
  secrets.set("prowlarr.apikey", "prowlarrkey");
  const docker = {} as Docker;
  ctx = { config, store, secrets, docker, url: (s) => `http://${s}`, container: () => "box", log: () => {} };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace("/api/v1", "");
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}`);
    const body = init?.body ? (JSON.parse(String(init.body)) as Item) : undefined;
    const id = Number(path.split("/")[2]);
    if (path === "/indexer/schema") return Response.json(["a", "b", "c"].map((x) => item(x)));
    if (path === "/appprofile") return Response.json(profiles);
    if (path === "/tag") return Response.json([{ id: 7, label: "flaresolverr" }]);
    if (path === "/command") return Response.json({}, { status: 201 });
    if (method === "DELETE") {
      if (delFails) return Response.json({ message: "database is locked" }, { status: 500 });
      list = list.filter((i) => i.id !== id);
      return Response.json({});
    }
    if (!body) return Response.json(list.map(masked));
    const problems = refuse(body);
    if (problems) return Response.json(problems, { status: 400 });
    if (method === "POST") {
      clock++;
      const made = { ...body, id: clock, added: new Date(Date.now() + clock * 1000).toISOString() };
      if (init?.signal && adding > (limits.get(init.signal) ?? 0)) {
        late.push(made);
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      list.push(made);
      return Response.json(masked(made), { status: 201 });
    }
    const before = list.find((i) => i.id === id) as Item;
    const fields = body.fields.map((f) =>
      f.value === "********" ? { ...f, value: before.fields.find((x) => x.name === f.name)?.value } : f,
    );
    const after = { ...body, id, added: before.added, fields };
    list = list.map((i) => (i.id === id ? after : i));
    return Response.json(masked(after), { status: 202 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const apply = (...entries: Entry[]) => {
  calls = [];
  ctx.config.sources.indexers = entries.map((e) => e);
  return indexers(ctx);
};
const withKey = (key: string, name = "a") => ({ name, fields: { apiKey: key } });
const badKey = (i: Item): Problem[] | undefined =>
  secret(i) === "wrong-key" ? [{ propertyName: "ApiKey", errorMessage: "Invalid API key wrong-key" }] : undefined;
const down = (): Problem[] => [
  { propertyName: "", errorMessage: "Unable to connect: [500] at [http://site.test/api?t=caps&apikey=fixture-key-1]" },
];

it("adds what is missing, and a second run writes nothing", async () => {
  profiles = [{ id: 4 }, { id: 5 }];
  expect(await apply(withKey(KEY), "b")).toEqual({ status: "done", detail: "added Site a, added Site b" });
  expect(secret(find("a"))).toBe(KEY);
  expect(find("a")?.appProfileId).toBe(4);
  expect(writes().at(-1)).toBe("POST /command");
  expect(await apply(withKey(KEY), "b")).toEqual({ status: "ok", detail: "2 present" });
  expect(calls).toEqual(["GET /indexer"]);
  // the key itself is in Prowlarr and loge.yaml only
  expect(readFileSync(join(ctx.store.dataDir, "state.json"), "utf8")).not.toContain(KEY);
});

it("sends a changed field once and keeps what the user set in Prowlarr", async () => {
  await apply(withKey(KEY));
  const a = find("a") as Item;
  a.priority = 10;
  expect(await apply(withKey("fixture-key-2"))).toEqual({ status: "done", detail: "updated Site a" });
  expect(writes()).toEqual([`PUT /indexer/${a.id}`, "POST /command"]);
  expect(secret(find("a"))).toBe("fixture-key-2");
  expect(find("a")?.priority).toBe(10);
  await apply(withKey("fixture-key-2"));
  expect(writes()).toEqual([]);
  // the priority still counts as the user's change
  expect((await apply()).detail).toContain("Site a stays in Prowlarr although it is unticked: it was changed there");
  expect(find("a")).toBeDefined();
});

it("puts a field that is gone from the config back to the catalog's value, and keeps masked ones", async () => {
  await apply({ name: "a", fields: { apiKey: KEY, sort: "size" } });
  await apply(withKey(KEY));
  expect(find("a")?.fields.find((f) => f.name === "sort")?.value).toBe("date");
  expect(secret(find("a"))).toBe(KEY);
});

it("leaves a field alone that was changed in Prowlarr as well", async () => {
  await apply({ name: "a", fields: { sort: "size" } });
  const sort = find("a")?.fields.find((f) => f.name === "sort");
  if (sort) sort.value = "seeders";
  const r = await apply({ name: "a", fields: { sort: "name" } });
  expect(r.detail).toMatch(/^warning: a: the new fields were not sent, because sort was changed in Prowlarr/);
  expect(writes()).toEqual([]);
  // the same value on both sides is no conflict
  expect(await apply({ name: "a", fields: { sort: "seeders" } })).toEqual({ status: "ok", detail: "1 present" });
});

it("removes an unticked indexer it added, also the last one", async () => {
  await apply("a", "b");
  expect(await apply("b")).toEqual({ status: "done", detail: "removed Site a" });
  expect(await apply()).toEqual({ status: "done", detail: "removed Site b" });
  expect(list).toEqual([]);
  expect(await apply()).toEqual({ status: "ok", detail: "none configured (sources.indexers)" });
  expect(calls).toEqual([]);
});

it("never touches the user's own, whether the config names them or not", async () => {
  list = [item("a", { id: 90, added: "2025-01-01T00:00:00Z" }), item("c", { id: 91, added: "2025-01-01T00:00:01Z" })];
  const before = structuredClone(list);
  // also the first run of an existing install: it only takes note
  expect(await apply("a")).toEqual({ status: "ok", detail: "1 present" });
  expect((await apply(withKey(KEY))).detail).toContain("a: the new fields were not sent, because Loge has no record");
  expect((await apply()).detail).toContain("Site a stays in Prowlarr although it is unticked: Loge has no record");
  expect((await apply()).detail).toBe("none configured (sources.indexers)");
  expect(writes()).toEqual([]);
  expect(list).toEqual(before);
});

it("does not take another indexer with the same id for its own", async () => {
  await apply("a");
  // another Prowlarr, or a database started anew
  list = [item("a", { id: find("a")?.id, added: "2020-01-01T00:00:00Z" })];
  await apply();
  expect(writes()).toEqual([]);
  expect(list).toHaveLength(1);
});

it("adds one again that was deleted in Prowlarr, and keeps one the config names another way", async () => {
  await apply("a");
  list = [];
  expect((await apply("a")).detail).toBe("added Site a");
  await apply("Site a", "a");
  expect(await apply("Site a")).toEqual({ status: "ok", detail: "1 present" });
  expect(list).toHaveLength(1);
  expect((await apply()).detail).toBe("removed Site a");
});

it("tries a removal again that Prowlarr did not manage", async () => {
  await apply("a");
  delFails = true;
  await expect(apply()).rejects.toThrow("Prowlarr did not remove 1 unticked indexer(s)");
  delFails = false;
  expect((await apply()).detail).toBe("removed Site a");
});

it("names the field Prowlarr rejects without its value, and waits for a change", async () => {
  refuse = badKey;
  const why = "a: apiKey: Invalid API key *** (tried again once its fields are changed on Sources)";
  expect(await apply(withKey("wrong-key"), "b")).toEqual({
    status: "done",
    detail: `warning: ${why} (added Site b)`,
  });
  expect(vi.mocked(console.log).mock.calls.flat().join()).not.toContain("wrong-key");
  vi.setSystemTime(Date.now() + 3 * DAY);
  expect((await apply(withKey("wrong-key"), "b")).detail).toBe(`warning: ${why} (1 present)`);
  expect(writes()).toEqual([]);
  expect((await apply(withKey(KEY), "b")).detail).toBe("added Site a");
  expect(ctx.store.get("prowlarr.failed")).toEqual({});
});

it("reports a refused update the same way, and the old fields stay", async () => {
  await apply(withKey(KEY));
  refuse = badKey;
  expect((await apply(withKey("wrong-key"))).detail).toContain("a: apiKey: Invalid API key ***");
  expect(secret(find("a"))).toBe(KEY);
  await apply(withKey("wrong-key"));
  expect(writes()).toEqual([]);
  expect((await apply(withKey("fixture-key-3"))).detail).toBe("updated Site a");
});

it("tries a site that is down again after a day, or at once with other fields", async () => {
  await apply("b");
  refuse = down;
  expect(await apply("a", "b")).toEqual({
    status: "ok",
    detail: "1 present; left out for now (not reachable, tried again within a day): a",
  });
  expect((await apply("a", "b")).detail).toBe("1 present; 1 not reachable lately, tried again within a day");
  expect(writes()).toEqual([]);
  // with fields of the user's own the reason is shown, without the address and the key in it
  const own = (await apply(withKey(KEY), "b")).detail;
  expect(writes()).toEqual(["POST /indexer"]);
  expect(own).toContain("a: Unable to connect: [500] at [(address)] (tried again within a day, or once");
  expect(own).not.toContain(KEY);
  refuse = () => undefined;
  vi.setSystemTime(Date.now() + DAY);
  expect((await apply(withKey(KEY), "b")).detail).toBe("added Site a");
});

it("waits for a slow site, so that the indexer stays Loge's", async () => {
  adding = 3 * 60_000;
  expect((await apply("a")).detail).toBe("added Site a");
  expect((await apply(withKey(KEY))).detail).toBe("updated Site a");
  expect((await apply()).detail).toBe("removed Site a");
});

it("says so when one shows up that Loge sent without an answer, and never touches it: it may be the user's", async () => {
  await apply("b");
  adding = DAY;
  expect((await apply("a", "b")).detail).toContain("left out for now");
  adding = 0;
  list.push(...late);
  const before = structuredClone(find("a"));
  const r = await apply("a", "b");
  expect(r.detail).toMatch(/^warning: a is in Prowlarr, but Loge had no answer when it sent it there/);
  expect(r.detail).toContain("delete it in Prowlarr and Apply again");
  expect(await apply("a", "b")).toEqual({ status: "ok", detail: "2 present" }); // said once
  await apply(withKey(KEY), "b");
  await apply("b");
  expect(writes()).toEqual([]);
  expect(find("a")).toEqual(before);
});

it("knows of one it sent when Loge itself ends before the answer, and tries again at once when it is not there", async () => {
  await apply("b");
  /** what is in state.json while Prowlarr still asks the site */
  let ended: unknown;
  refuse = () => {
    ended = structuredClone(ctx.store.get("prowlarr.failed"));
    return undefined;
  };
  await apply("a", "b");
  const made = find("a") as Item;
  const cutShort = () => {
    ctx.store.set("prowlarr.failed", structuredClone(ended));
    ctx.store.set("prowlarr.added", {});
  };
  cutShort();
  expect((await apply("a", "b")).detail).toMatch(/^warning: a is in Prowlarr, but Loge had no answer/);
  cutShort();
  list = list.filter((i) => i !== made);
  expect((await apply("a", "b")).detail).toBe("added Site a");
});

it("fails only when no indexer works", async () => {
  refuse = down;
  await expect(apply("a")).rejects.toThrow("no indexer could be added: a: Unable to connect");
  await expect(apply("unknown")).rejects.toThrow("unknown: not in Prowlarr's catalog");
  refuse = badKey;
  await expect(apply(withKey("wrong-key"))).rejects.toThrow("a: apiKey: Invalid API key ***");
  await expect(apply(withKey("wrong-key"))).rejects.toThrow("a: apiKey"); // and does not turn green untried
  expect(writes()).toEqual([]);
});

it("goes through FlareSolverr where Cloudflare stands in front", async () => {
  refuse = (i) =>
    i.tags.includes(7) ? undefined : [{ propertyName: "", errorMessage: "HTTP request failed: [403:Forbidden]" }];
  expect((await apply("a")).detail).toBe("added Site a (via FlareSolverr)");
  expect((await apply()).detail).toBe("removed Site a");
});

it("reads the waits an older Loge saved, and drops those the config no longer names", async () => {
  await apply("b");
  ctx.store.set("prowlarr.unreachable", { a: Date.now() - DAY / 2, gone: Date.now() });
  expect((await apply("a", "b")).detail).toBe("1 present; 1 not reachable lately, tried again within a day");
  expect(writes()).toEqual([]);
  expect(ctx.store.get("prowlarr.unreachable")).toBeUndefined();
  expect(Object.keys(ctx.store.get<object>("prowlarr.failed") ?? {})).toEqual(["a"]);
  vi.setSystemTime(Date.now() + DAY / 2);
  expect((await apply("a", "b")).detail).toBe("added Site a");
});
