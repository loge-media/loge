import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Store } from "../src/secrets.ts";
import { backupData, checkCopy, restoreData } from "../src/update-copy.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "loge-store-lock-"));
/** Advice to remove or move the lock file; given only where no Loge process can be holding it. */
const REMOVE = /delete|remove|move .*aside/i;
/** The error `fn` throws (fails the test when it throws none). */
const thrown = (fn: () => void): Error => {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected an error");
};
/** File permissions are not checked for root, and Windows has none of this kind. */
const posixUser = process.platform !== "win32" && process.getuid?.() !== 0;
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
    const busy = thrown(() => new Store(dir, { lockWaitMs: 200 }).set("impatient", 1));
    expect(busy.message).toMatch(
      /state\.json was not changed: another Loge process has held .*state\.json\.lock for more than 0 s/,
    );
    expect(busy.message).not.toMatch(REMOVE); // the holder is alive: removing its lock would let the next writer in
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

  it("says to stop Loge before moving aside a lock file that holds something else, and changes nothing", () => {
    const dir = tmp();
    const store = new Store(dir);
    store.set("k", 1);
    writeFileSync(join(dir, "state.json.lock"), "this is not a database, it is something else entirely".repeat(10));
    const e = thrown(() => store.set("k", 2));
    expect(e.message).toMatch(
      /state\.json\.lock holds something other than Loge's lock \(SQLite: file is not a database\)/,
    );
    expect(e.message).toMatch(/Stop every Loge process .*, then move the file aside/);
    expect(store.get("k")).toBe(1);
    expect(existsSync(join(dir, "state.json.lock"))).toBe(true);
  });

  it.runIf(posixUser)("refuses a lock file it may not write, which SQLite would open read-only and not lock", () => {
    const dir = tmp();
    const store = new Store(dir);
    store.set("k", 1);
    chmodSync(join(dir, "state.json.lock"), 0o400);
    const e = thrown(() => store.set("k", 2));
    expect(e.message).toMatch(/state\.json was not changed: Loge may not write .*state\.json\.lock \(EACCES\)/);
    expect(e.message).toMatch(/`loge doctor` lists what it cannot write/);
    expect(e.message).not.toMatch(REMOVE);
    expect(store.get("k")).toBe(1);
  });

  it.runIf(posixUser)(
    "says what to check when the lock cannot be opened or created, without advice to remove it",
    () => {
      const folder = tmp();
      new Store(folder);
      mkdirSync(join(folder, "state.json.lock")); // a folder where the lock file belongs
      const a = thrown(() => new Store(folder).set("k", 1));
      expect(a.message).toMatch(
        /state\.json\.lock cannot be opened or created \(SQLite: unable to open database file\)/,
      );
      expect(a.message).not.toMatch(REMOVE);

      const readOnly = tmp();
      const store = new Store(readOnly);
      chmodSync(readOnly, 0o500); // the data folder itself may not be written: no lock file can be made
      try {
        const b = thrown(() => store.set("k", 1));
        expect(b.message).toMatch(/cannot be opened or created .*`loge doctor` checks the data folder/);
        expect(b.message).not.toMatch(REMOVE);
      } finally {
        chmodSync(readOnly, 0o700);
      }
      expect(existsSync(join(readOnly, "state.json"))).toBe(false);
    },
  );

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

const RUNNER = new URL("../src/panel/runner.ts", import.meta.url).href;
const UPDATE_COPY = new URL("../src/update-copy.ts", import.meta.url).href;

/**
 * `loge apply` saving its result (recordCliRun, as src/main.ts does), stopped after its temp file is written and
 * before the rename that puts it in place, until the file `go` appears in `dir`.
 */
const pausedRecord = (dir: string) =>
  proc(
    dir,
    `const { createRequire, syncBuiltinESMExports } = await import("node:module");
     const fs = createRequire(import.meta.url)("node:fs");
     const rename = fs.renameSync;
     fs.renameSync = (from, to) => {
       if (String(to).endsWith("state.json")) {
         say("paused " + from);
         while (!fs.existsSync(${JSON.stringify(join(dir, "go"))})) sleep(10);
       }
       return rename(from, to);
     };
     syncBuiltinESMExports(); // fsutil.ts imports renameSync by name
     const { recordCliRun } = await import(${JSON.stringify(RUNNER)});
     recordCliRun(store, { results: [], failed: 0, changed: 3, seconds: 1 });
     say("recorded");`,
  );

/** A rollback putting the settings of `copy` back (restoreData, as the update helper does under the run lock). */
const restorer = (dir: string, copy: string) =>
  proc(
    dir,
    `const { restoreData } = await import(${JSON.stringify(UPDATE_COPY)});
     say("restoring");
     await restoreData(${JSON.stringify(dir)}, ${JSON.stringify(copy)});
     say("restored");`,
  );

/** Every line `child` writes, as it comes. */
const lines = (child: ChildProcess) => {
  const out: string[] = [];
  let rest = "";
  child.stdout?.on("data", (b: Buffer) => {
    const parts = (rest + b.toString()).split("\n");
    rest = parts.pop() ?? "";
    out.push(...parts);
  });
  return out;
};

describe("a write that is under way while a rollback restores the settings (#10, #60)", () => {
  it("keeps the restored settings: the restore waits for the write, and the write cannot land on top", async () => {
    const dir = tmp();
    new Store(dir).set("mark", "before the update");
    const copy = join(dir, "update", "copy");
    await backupData(dir, copy);
    new Store(dir).set("mark", "after the update");
    new Store(dir).set("added", "by the newer release");

    const record = pausedRecord(dir);
    const recordOut = lines(record);
    await vi.waitFor(() => expect(recordOut.some((l) => l.startsWith("paused "))).toBe(true), { timeout: 10_000 });
    // its temp file is in the data folder, and the restore leaves temp files where they are
    const temp = recordOut.find((l) => l.startsWith("paused "))?.slice(7) ?? "";
    expect(temp).toMatch(/state\.json\.\d+\.[0-9a-f]+\.tmp$/);
    expect(existsSync(temp)).toBe(true);

    const restore = restorer(dir, copy);
    const restoreOut = lines(restore);
    await vi.waitFor(() => expect(restoreOut).toContain("restoring"), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 700));
    // the restore waits for the lock the paused write holds: nothing is swapped yet
    expect(restoreOut).not.toContain("restored");
    expect(state(dir).mark).toBe("after the update");

    writeFileSync(join(dir, "go"), "");
    const [rec, res] = await Promise.all([record.done, restore.done]);
    expect([rec.err, res.err]).toEqual(["", ""]);
    expect(recordOut).toContain("recorded");
    expect(restoreOut).toContain("restored");
    // exactly the settings of the copy: the write went in first and was replaced with the rest
    expect(state(dir)).toEqual({ mark: "before the update" });
    expect(existsSync(temp)).toBe(false);
    // and the next write goes on from the restored state
    new Store(dir).set("next", 1);
    expect(state(dir)).toEqual({ mark: "before the update", next: 1 });
  }, 60_000);
});

describe("the state.json lock and an update's copy of the settings (#10, #60)", () => {
  /** Holds the lock without writing, as long as `ms`. */
  const holder = (dir: string, ms: number) => proc(dir, `store.locked(() => { say("holding"); sleep(${ms}); });`);

  it("copies a whole state.json while other processes write it, and leaves locks and temp files out", async () => {
    const dir = tmp();
    new Store(dir).set("before", 1);
    const N = 1_000;
    const writers = [writer(dir, "a", N), writer(dir, "b", N)];
    let running = writers.length;
    for (const w of writers) void w.done.then(() => running--);
    // copy again and again while both write, from their first key on
    while (running && indices(state(dir), "a").length + indices(state(dir), "b").length === 0)
      await new Promise((r) => setTimeout(r, 2));
    const copies: string[] = [];
    while (running && copies.length < 50) {
      const copy = join(dir, "update", `copy${copies.length}`);
      await backupData(dir, copy);
      copies.push(copy);
    }
    expect((await Promise.all(writers.map((w) => w.done))).map((r) => r.err)).toEqual(["", ""]);
    let midway = 0;
    for (const copy of copies) {
      const m = await checkCopy(copy); // every file is what the manifest says
      expect(Object.keys(m.data).filter((f) => /\.lock|\.tmp$|journal/.test(f))).toEqual([]);
      const s = JSON.parse(readFileSync(join(copy, "data", "state.json"), "utf8")) as Record<string, unknown>;
      expect(s.before).toBe(1);
      // each copy is one complete state: an unbroken run of each writer's keys
      for (const n of ["a", "b"]) expect(indices(s, n)).toEqual([...Array(indices(s, n).length).keys()]);
      const got = indices(s, "a").length + indices(s, "b").length;
      if (got > 0 && got < 2 * N) midway++;
    }
    expect(midway).toBeGreaterThan(0); // the copies were really made while the writers wrote
    for (const n of ["a", "b"]) expect(indices(state(dir), n)).toEqual([...Array(N).keys()]);
  }, 60_000);

  it("waits for a process that holds the lock before it restores, keeps the lock file, and writes go on", async () => {
    const dir = tmp();
    new Store(dir).set("before", 1);
    const copy = join(dir, "update", "copy");
    await backupData(dir, copy);
    new Store(dir).set("after", 1);
    const lock = statSync(join(dir, "state.json.lock")).ino;

    const h = holder(dir, 1_500);
    await heard(h, "holding");
    const t0 = Date.now();
    await restoreData(dir, copy); // the swap waits for the lock
    expect(Date.now() - t0).toBeGreaterThan(800);
    expect((await h.done).err).toBe("");
    // the same lock file: it was neither replaced nor removed
    expect(statSync(join(dir, "state.json.lock")).ino).toBe(lock);
    expect(state(dir)).toEqual({ before: 1 });

    const writers = ["a", "b", "c"].map((n) => writer(dir, n, 50));
    expect((await Promise.all(writers.map((w) => w.done))).map((r) => r.err)).toEqual(["", "", ""]);
    const s = state(dir);
    expect(s.before).toBe(1);
    expect(s.after).toBeUndefined(); // the restore went back to the copy
    for (const n of ["a", "b", "c"]) expect(indices(s, n)).toEqual([...Array(50).keys()]);
    expect(files(dir)).toEqual(["secrets", "state.json", "state.json.lock", "update"]);
  }, 60_000);
});
