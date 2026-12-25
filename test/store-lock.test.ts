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
 * `writeDurable`, `existsSync`, `sleep(ms)` and `say(text)` (a line on stdout, written at once).
 */
function proc(dir: string, body: string): ChildProcess & { done: Promise<{ code: number | null; err: string }> } {
  const script = `
    const { Store } = await import(${JSON.stringify(SECRETS)});
    const { writeDurable } = await import(${JSON.stringify(FSUTIL)});
    const { existsSync, readFileSync, writeFileSync, writeSync } = await import("node:fs");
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

/** Says "writing", then sets `name.0` … `name.<times-1>`, one `set()` each. */
const writer = (dir: string, name: string, times: number) =>
  proc(dir, `say("writing"); for (let i = 0; i < ${times}; i++) store.set(${JSON.stringify(`${name}.`)} + i, i);`);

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
 * What a process that holds the lock waits for: the test decides when it goes on, not a time, which a busy machine would
 * use up before the test has looked. The file is next to the data folder, not in it.
 */
const goFile = (dir: string) => `${dir}.go`;
const letGo = (dir: string) => writeFileSync(goFile(dir), "");
const untilLetGo = (dir: string) => `while (!existsSync(${JSON.stringify(goFile(dir))})) sleep(10);`;

/**
 * Holds the lock as a write does that is still in its fsync: it has read state.json, sets `slow`, and writes only
 * once the test lets it go (`letGo()`).
 */
const slowWriter = (dir: string) =>
  proc(
    dir,
    `store.locked(() => {
       const s = store.load();
       s.slow = "kept";
       say("holding");
       ${untilLetGo(dir)}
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
    expect(readdirSync(dir).sort()).toEqual(["secrets", "state.json", "state.json.lock", "state.json.lock.next"]);
  }, 60_000);

  it("loses nothing when a writer is killed in the middle, and the others go on at once", async () => {
    const dir = tmp();
    const victim = writer(dir, "v", 100_000);
    const others = [writer(dir, "a", 200), writer(dir, "b", 200)];
    // wait until the victim has written some, then kill it, at whatever point of a write it is; on a busy machine the others may be ahead for a while
    for (let i = 0; i < 4000 && !(existsSync(join(dir, "state.json")) && indices(state(dir), "v").length > 20); i++)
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
    expect(files(dir)).toEqual(["secrets", "state.json", "state.json.lock", "state.json.lock.next"]);
  }, 60_000);

  it("frees the lock of a process killed while holding it, for every waiting process at once", async () => {
    const dir = tmp();
    const holder = slowWriter(dir);
    await heard(holder, "holding");
    const waiting = ["a", "b", "c"].map((n) => writer(dir, n, 50));
    await Promise.all(waiting.map((w) => heard(w, "writing")));
    await new Promise((r) => setTimeout(r, 300));
    // nothing got through while the lock was held
    expect(existsSync(join(dir, "state.json"))).toBe(false);
    holder.kill("SIGKILL");
    const results = await Promise.all(waiting.map((w) => w.done));
    // none of them gave up: the lock was theirs when the holder was gone, not after some stale age
    expect(results.map((r) => r.err)).toEqual(["", "", ""]);
    const s = state(dir);
    for (const n of ["a", "b", "c"]) expect(indices(s, n)).toEqual([...Array(50).keys()]);
    expect(s.slow).toBeUndefined(); // the killed write never landed
    // and it left nothing behind but the lock file itself (no SQLite journal)
    expect(files(dir)).toEqual(["secrets", "state.json", "state.json.lock", "state.json.lock.next"]);
  }, 60_000);

  it("leaves no SQLite journal behind when the last writer is killed while holding the lock", async () => {
    const dir = tmp();
    new Store(dir).set("before", 1);
    const holder = slowWriter(dir);
    await heard(holder, "holding");
    expect(files(dir)).toEqual(["secrets", "state.json", "state.json.lock", "state.json.lock.next"]);
    holder.kill("SIGKILL");
    await holder.done;
    expect(files(dir)).toEqual(["secrets", "state.json", "state.json.lock", "state.json.lock.next"]);
    expect(state(dir)).toEqual({ before: 1 });
  }, 60_000);

  it("never takes the lock from a slow writer, however old the lock file looks", async () => {
    const dir = tmp();
    new Store(dir).set("before", 1);
    const holder = slowWriter(dir);
    await heard(holder, "holding");
    // a lock judged by its age would be taken over now
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(dir, "state.json.lock"), old, old);
    // a writer that waits less long than the slow one needs: refused, nothing removed, nothing written
    const busy = thrown(() => new Store(dir, { lockWaitMs: 200 }).set("impatient", 1));
    expect(busy.message).toMatch(
      /state\.json was not changed: other Loge processes have held .*state\.json\.lock for more than 0 s/,
    );
    expect(busy.message).not.toMatch(REMOVE); // the holder is alive: removing its lock would let the next writer in
    expect(existsSync(join(dir, "state.json.lock"))).toBe(true);
    // one that waits long enough gets its turn after the slow write, and both changes are there
    const patient = writer(dir, "after", 1);
    await heard(patient, "writing");
    letGo(dir);
    expect([(await holder.done).err, (await patient.done).err]).toEqual(["", ""]);
    expect(state(dir)).toEqual({ before: 1, slow: "kept", "after.0": 0 });
  }, 60_000);

  it("lets a waiting process go before the one that just had the lock and wants it again", async () => {
    const dir = tmp();
    const turns = `${dir}.turns`;
    // holds the lock nearly all the time: 50 ms each, and takes it again at once
    const greedy = proc(
      dir,
      `for (let n = 1; !existsSync(${JSON.stringify(goFile(dir))}); n++)
         store.locked(() => { writeFileSync(${JSON.stringify(turns)}, String(n)); if (n === 1) say("holding"); sleep(50); });`,
    );
    await heard(greedy, "holding");
    const waiter = proc(
      dir,
      `const turn = () => Number(readFileSync(${JSON.stringify(turns)}, "utf8"));
       for (let i = 0; i < 5; i++) {
         const before = turn();
         say("waited " + store.locked(() => turn() - before));
       }`,
    );
    const out = lines(waiter);
    const { err } = await waiter.done;
    letGo(dir);
    expect([err, (await greedy.done).err]).toEqual(["", ""]);
    const waited = out.filter((l) => l.startsWith("waited ")).map((l) => Number(l.slice(7)));
    expect(waited).toHaveLength(5);
    // a turn or two of the other each time; it took dozens, or never got the lock, when both only asked now and then
    expect(Math.min(...waited)).toBeLessThanOrEqual(2);
    expect(Math.max(...waited)).toBeLessThan(15);
  }, 60_000);

  it("starts on a first install without state.json or lock, and keeps the lock file private", () => {
    const dir = tmp();
    const store = new Store(dir);
    expect(readdirSync(dir)).toEqual(["secrets"]);
    store.set("k", 1);
    expect(store.get("k")).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(["secrets", "state.json", "state.json.lock", "state.json.lock.next"]);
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
    await vi.waitFor(() => expect(recordOut.some((l) => l.startsWith("paused "))).toBe(true), { timeout: 20_000 });
    // its temp file is in the data folder, and the restore leaves temp files where they are
    const temp = recordOut.find((l) => l.startsWith("paused "))?.slice(7) ?? "";
    expect(temp).toMatch(/state\.json\.\d+\.[0-9a-f]+\.tmp$/);
    expect(existsSync(temp)).toBe(true);

    const restore = restorer(dir, copy);
    const restoreOut = lines(restore);
    await vi.waitFor(() => expect(restoreOut).toContain("restoring"), { timeout: 20_000 });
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

const LOCK = new URL("../src/lock.ts", import.meta.url).href;

/**
 * A rollback in its own process, like the update helper: it holds the run lock and restores `copy`, on a disk where
 * every removal takes `slowMs`, and a synchronous one `blockMs`. It reports the longest time its event loop, which also
 * runs the run lock's heartbeat, did not get to run.
 */
const slowRestore = (dir: string, copy: string, slowMs: number, blockMs = slowMs) =>
  proc(
    dir,
    `const { createRequire, syncBuiltinESMExports } = await import("node:module");
     const fs = createRequire(import.meta.url)("node:fs");
     const rmSync = fs.rmSync;
     fs.rmSync = (...a) => { sleep(${blockMs}); return rmSync(...a); };
     const rm = fs.promises.rm;
     fs.promises.rm = async (...a) => { await new Promise((r) => setTimeout(r, ${slowMs})); return rm(...a); };
     syncBuiltinESMExports();
     const { acquireRunLock } = await import(${JSON.stringify(LOCK)});
     const { restoreData } = await import(${JSON.stringify(UPDATE_COPY)});
     const lock = acquireRunLock(${JSON.stringify(dir)}, "panel rollback");
     let last = Date.now(), gap = 0;
     const tick = setInterval(() => { const t = Date.now(); gap = Math.max(gap, t - last); last = t; }, 20);
     say("restoring");
     await restoreData(${JSON.stringify(dir)}, ${JSON.stringify(copy)});
     clearInterval(tick);
     gap = Math.max(gap, Date.now() - last);
     lock.check();
     lock.release();
     say("gap " + gap);`,
  );

describe("a rollback on a slow disk keeps the run lock alive (#10, #60)", () => {
  /** Settings with a few entries, each removal of which is slow below. */
  const settings = async () => {
    const dir = tmp();
    const store = new Store(dir);
    store.set("mark", "before");
    for (const n of ["a", "b", "c"]) store.setSecret(`s${n}`, n);
    writeFileSync(join(dir, "loge.yaml"), "version: 1\n");
    writeFileSync(join(dir, "panel.db"), "db");
    const copy = join(dir, "update", "copy");
    await backupData(dir, copy);
    store.set("mark", "after");
    writeFileSync(join(dir, "loge.yaml"), "version: 1 # changed\n");
    return { dir, copy };
  };

  it("does no slow work while it holds the lock: its event loop, and the heartbeat with it, keeps running", async () => {
    const { dir, copy } = await settings();
    // far apart, so that a loop held up by a busy machine is not taken for one that a removal blocked
    const r = slowRestore(dir, copy, 200, 15_000);
    const out = lines(r);
    expect((await r.done).err).toBe("");
    const gap = Number(out.find((l) => l.startsWith("gap "))?.slice(4));
    expect(gap).toBeLessThan(15_000); // no removal was done while the loop was blocked
    expect(state(dir)).toEqual({ mark: "before" });
    expect(readFileSync(join(dir, "loge.yaml"), "utf8")).toBe("version: 1\n");
    // what was replaced is gone, after the swap
    expect(readdirSync(join(dir, "update")).sort()).toEqual(["copy"]);
  }, 60_000);

  it("puts the settings back when the swap fails half-way, and a later restore still works", async () => {
    const { dir, copy } = await settings();
    const before = Object.fromEntries(
      ["loge.yaml", "state.json", "panel.db", "secrets/sa"].map((f) => [f, readFileSync(join(dir, f), "utf8")]),
    );
    // the rename of the restored secrets into the data folder fails, after the others went in
    const failing = proc(
      dir,
      `const { createRequire, syncBuiltinESMExports } = await import("node:module");
       const fs = createRequire(import.meta.url)("node:fs");
       const rename = fs.renameSync;
       fs.renameSync = (from, to) => {
         if (String(from).endsWith("/restoring/secrets")) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
         return rename(from, to);
       };
       syncBuiltinESMExports();
       const { restoreData } = await import(${JSON.stringify(UPDATE_COPY)});
       try { await restoreData(${JSON.stringify(dir)}, ${JSON.stringify(copy)}); say("restored"); }
       catch (e) { say("failed: " + e.message); }`,
    );
    const out = lines(failing);
    expect((await failing.done).err).toBe("");
    expect(out.find((l) => l.startsWith("failed: "))).toMatch(
      /the settings could not be swapped in \(EIO: i\/o error\)$/,
    );
    // exactly what was there before, not a mix
    for (const [f, text] of Object.entries(before)) expect(readFileSync(join(dir, f), "utf8")).toBe(text);
    expect(state(dir)).toEqual({ mark: "after" });
    // the copy is untouched, and the next try restores it
    await restoreData(dir, copy);
    expect(state(dir)).toEqual({ mark: "before" });
    expect(readdirSync(join(dir, "update")).sort()).toEqual(["copy"]);
  }, 60_000);

  // About 75 s each, so only on request: LOGE_SLOW_TESTS=1 pnpm vitest run test/store-lock.test.ts
  it.runIf(process.env.LOGE_SLOW_TESTS)(
    "lets no other run take the run lock while it removes slowly for longer than the lock goes stale",
    async () => {
      const { dir, copy } = await settings();
      const { acquireRunLock, LockedError, STALE_MS } = await import("../src/lock.ts");
      // longer in all than a lock goes stale, with or without a beat in between
      const r = slowRestore(dir, copy, Math.ceil((STALE_MS + 10_000) / 4));
      await heard(r, "restoring");
      let taken = 0;
      let running = true;
      void r.done.then(() => {
        running = false;
      });
      while (running) {
        try {
          acquireRunLock(dir, "job test").release();
          taken++;
        } catch (e) {
          if (!(e instanceof LockedError)) throw e;
        }
        await new Promise((res) => setTimeout(res, 1_000));
      }
      expect((await r.done).err).toBe("");
      expect(taken).toBe(0);
      expect(state(dir)).toEqual({ mark: "before" });
    },
    180_000,
  );
});

describe("the state.json lock and an update's copy of the settings (#10, #60)", () => {
  /** Holds the lock without writing until `letGo()`. */
  const holder = (dir: string) => proc(dir, `store.locked(() => { say("holding"); ${untilLetGo(dir)} });`);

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

    const h = holder(dir);
    await heard(h, "holding");
    const restore = restorer(dir, copy);
    const out = lines(restore);
    // everything is ready next to the settings; the swap waits for the lock
    await vi.waitFor(() => expect(existsSync(join(dir, "update", "restoring", "state.json"))).toBe(true), {
      timeout: 20_000,
    });
    await new Promise((r) => setTimeout(r, 500));
    expect(out).not.toContain("restored");
    expect(state(dir)).toEqual({ before: 1, after: 1 });
    letGo(dir);
    expect([(await h.done).err, (await restore.done).err]).toEqual(["", ""]);
    // the same lock file: it was neither replaced nor removed
    expect(statSync(join(dir, "state.json.lock")).ino).toBe(lock);
    expect(state(dir)).toEqual({ before: 1 });

    const writers = ["a", "b", "c"].map((n) => writer(dir, n, 50));
    expect((await Promise.all(writers.map((w) => w.done))).map((r) => r.err)).toEqual(["", "", ""]);
    const s = state(dir);
    expect(s.before).toBe(1);
    expect(s.after).toBeUndefined(); // the restore went back to the copy
    for (const n of ["a", "b", "c"]) expect(indices(s, n)).toEqual([...Array(50).keys()]);
    expect(files(dir)).toEqual(["secrets", "state.json", "state.json.lock", "state.json.lock.next", "update"]);
  }, 60_000);
});
