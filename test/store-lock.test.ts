import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Store } from "../src/secrets.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "loge-store-lock-"));
const SECRETS = new URL("../src/secrets.ts", import.meta.url).href;
const FSUTIL = new URL("../src/fsutil.ts", import.meta.url).href;
const state = (dir: string) => JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as Record<string, unknown>;
/** What is left in the data folder, without the temp file a killed writer may leave (removed later, see fsutil.ts). */
const files = (dir: string) =>
  readdirSync(dir)
    .filter((n) => !n.endsWith(".tmp"))
    .sort();

/**
 * Another Loge process on the same data folder, like `loge apply` next to the panel. `body` runs with `store`,
 * `writeDurable`, `sleep(ms)` and `say(text)` (a line on stdout, written at once).
 */
function proc(dir: string, body: string): ChildProcess & { done: Promise<{ code: number | null; err: string }> } {
  const script = `
    const { Store } = await import(${JSON.stringify(SECRETS)});
    const { writeDurable } = await import(${JSON.stringify(FSUTIL)});
    const { writeSync } = await import("node:fs");
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const say = (text) => writeSync(1, text + "\\n");
    const store = new Store(${JSON.stringify(dir)});
    ${body}
  `;
  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let err = "";
  child.stderr?.on("data", (b: Buffer) => {
    err += b.toString();
  });
  const done = new Promise<{ code: number | null; err: string }>((resolve) =>
    child.on("close", (code) => resolve({ code, err })),
  );
  return Object.assign(child, { done });
}

/** Sets `name.0` … `name.<times-1>`, one `set()` each. */
const writer = (dir: string, name: string, times: number) =>
  proc(dir, `for (let i = 0; i < ${times}; i++) store.set(${JSON.stringify(`${name}.`)} + i, i);`);

/** Resolves when the child has written `line` to stdout. */
const heard = (child: ChildProcess, line: string) =>
  new Promise<void>((resolve, reject) => {
    let out = "";
    child.stdout?.on("data", (b: Buffer) => {
      out += b.toString();
      if (out.split("\n").includes(line)) resolve();
    });
    child.on("close", () => reject(new Error(`child ended without saying "${line}"`)));
  });

/**
 * Holds the lock as a write does that is still in its fsync: it has read state.json, sets `slow`, and writes only
 * after `ms`.
 */
const slowWriter = (dir: string, ms: number) =>
  proc(
    dir,
    `store.locked(() => {
       const s = store.load();
       s.slow = "kept";
       say("holding");
       sleep(${ms});
       writeDurable(${JSON.stringify(join(dir, "state.json"))}, JSON.stringify(s), 0o600);
     });`,
  );

/** The keys `name.0`, `name.1`, … that are in `s`, sorted by their number. */
const indices = (s: Record<string, unknown>, name: string) =>
  Object.keys(s)
    .filter((k) => k.startsWith(`${name}.`))
    .map((k) => Number(k.slice(name.length + 1)))
    .sort((a, b) => a - b);

describe("state.json written by several processes at once (#10)", () => {
  it("keeps every key four processes set, and none of them fails", async () => {
    const dir = tmp();
    const results = await Promise.all(["a", "b", "c", "d"].map((n) => writer(dir, n, 150).done));
    expect(results).toEqual(Array(4).fill({ code: 0, err: "" }));
    const s = state(dir);
    for (const n of ["a", "b", "c", "d"]) expect(indices(s, n)).toEqual([...Array(150).keys()]);
    expect(readdirSync(dir).sort()).toEqual(["secrets", "state.json", "state.json.lock"]);
  }, 60_000);

  it("loses nothing when a writer is killed in the middle, and the others go on at once", async () => {
    const dir = tmp();
    const victim = writer(dir, "v", 100_000);
    const others = [writer(dir, "a", 200), writer(dir, "b", 200)];
    // wait until the victim has written some, then kill it, at whatever point of a write it is
    for (let i = 0; i < 400 && !(existsSync(join(dir, "state.json")) && indices(state(dir), "v").length > 20); i++)
      await new Promise((r) => setTimeout(r, 5));
    victim.kill("SIGKILL");
    expect((await victim.done).code).toBe(null);
    expect((await Promise.all(others.map((o) => o.done))).map((r) => r.err)).toEqual(["", ""]);
    const s = state(dir);
    expect(indices(s, "a")).toEqual([...Array(200).keys()]);
    expect(indices(s, "b")).toEqual([...Array(200).keys()]);
    // each set() wrote the whole state: what the victim saved is an unbroken run from 0, nothing in between went missing
    const v = indices(s, "v");
    expect(v.length).toBeGreaterThan(20);
    expect(v).toEqual([...Array(v.length).keys()]);
    expect(files(dir)).toEqual(["secrets", "state.json", "state.json.lock"]);
  }, 60_000);

  it("frees the lock of a process killed while holding it, for every waiting process at once", async () => {
    const dir = tmp();
    const holder = slowWriter(dir, 60_000);
    await heard(holder, "holding");
    const waiting = ["a", "b", "c"].map((n) => writer(dir, n, 50));
    await new Promise((r) => setTimeout(r, 300));
    // nothing got through while the lock was held
    expect(existsSync(join(dir, "state.json"))).toBe(false);
    const killed = Date.now();
    holder.kill("SIGKILL");
    const results = await Promise.all(waiting.map((w) => w.done));
    expect(results.map((r) => r.err)).toEqual(["", "", ""]);
    expect(Date.now() - killed).toBeLessThan(4_000); // not after some stale age: when the holder is gone
    const s = state(dir);
    for (const n of ["a", "b", "c"]) expect(indices(s, n)).toEqual([...Array(50).keys()]);
    expect(s.slow).toBeUndefined(); // the killed write never landed
    // and it left nothing behind but the lock file itself (no SQLite journal)
    expect(files(dir)).toEqual(["secrets", "state.json", "state.json.lock"]);
  }, 60_000);

  it("leaves no SQLite journal behind when the last writer is killed while holding the lock", async () => {
    const dir = tmp();
    new Store(dir).set("before", 1);
    const holder = slowWriter(dir, 60_000);
    await heard(holder, "holding");
    expect(files(dir)).toEqual(["secrets", "state.json", "state.json.lock"]);
    holder.kill("SIGKILL");
    await holder.done;
    expect(files(dir)).toEqual(["secrets", "state.json", "state.json.lock"]);
    expect(state(dir)).toEqual({ before: 1 });
  }, 60_000);

  it("never takes the lock from a slow writer, however old the lock file looks", async () => {
    const dir = tmp();
    new Store(dir).set("before", 1);
    const holder = slowWriter(dir, 1_500);
    await heard(holder, "holding");
    // a lock judged by its age would be taken over now
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(dir, "state.json.lock"), old, old);
    // a writer that waits less long than the slow one needs: refused, nothing removed, nothing written
    expect(() => new Store(dir, { lockWaitMs: 200 }).set("impatient", 1)).toThrow(
      /another Loge process has been writing .*state\.json for more than 0 s/,
    );
    expect(existsSync(join(dir, "state.json.lock"))).toBe(true);
    // one that waits long enough gets its turn after the slow write, and both changes are there
    new Store(dir).set("after", 1);
    expect((await holder.done).err).toBe("");
    expect(state(dir)).toEqual({ before: 1, slow: "kept", after: 1 });
  }, 60_000);

  it("starts on a first install without state.json or lock, and keeps the lock file private", () => {
    const dir = tmp();
    const store = new Store(dir);
    expect(readdirSync(dir)).toEqual(["secrets"]);
    store.set("k", 1);
    expect(store.get("k")).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(["secrets", "state.json", "state.json.lock"]);
    if (process.platform !== "win32") expect(statSync(join(dir, "state.json.lock")).mode & 0o777).toBe(0o600);
  });

  it("takes a lock file left from before (empty, any age) as free", () => {
    const dir = tmp();
    writeFileSync(join(dir, "state.json.lock"), "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(dir, "state.json.lock"), old, old);
    const store = new Store(dir);
    store.set("k", 1);
    expect(store.get("k")).toBe(1);
  });

  it("says what to do when the lock file is not a lock, and changes nothing", () => {
    const dir = tmp();
    const store = new Store(dir);
    store.set("k", 1);
    writeFileSync(join(dir, "state.json.lock"), "this is not a database, it is something else entirely".repeat(10));
    expect(() => store.set("k", 2)).toThrow(/state\.json\.lock cannot be used to lock .*Delete it/);
    expect(store.get("k")).toBe(1);
  });

  it("removes a temp file a crashed write left behind, but not one being written right now", () => {
    const dir = tmp();
    const store = new Store(dir);
    const left = join(dir, "state.json.99.abcd.tmp");
    const fresh = join(dir, "state.json.98.efgh.tmp");
    writeFileSync(left, "{");
    writeFileSync(fresh, "{");
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(left, old, old);
    store.set("k", 1);
    expect(existsSync(left)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });
});
