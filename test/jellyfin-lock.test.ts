import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../src/ctx.ts";
import { freeLock, lockTaken } from "../src/jellyfin-lock.ts";
import { setOwnImageForTest } from "../src/own-image.ts";
import { scrub, scrubLog } from "../src/scrub.ts";
import { readyOrFreed } from "../src/wire/jellyfin.ts";

const TAKEN = "2026-01-31 03:30:40.3772415+00:00";
const at = (iso: string) => Date.parse(iso);
let dir: string;
let file: string;

/** Jellyfin's database as a start that was cut off leaves it, with films in it. */
function database(lock?: string) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`CREATE TABLE "__EFMigrationsLock" ("Id" INTEGER PRIMARY KEY, "Timestamp" TEXT NOT NULL)`);
  db.exec("CREATE TABLE Films (Name TEXT)");
  for (let i = 0; i < 500; i++) db.prepare("INSERT INTO Films VALUES (?)").run(`Film ${i}`);
  if (lock) db.prepare(`INSERT INTO "__EFMigrationsLock" VALUES (1, ?)`).run(lock);
  db.close();
}
const films = (path = file) => {
  const db = new DatabaseSync(path);
  try {
    return (db.prepare("SELECT count(*) n FROM Films").get() as { n: number }).n;
  } finally {
    db.close();
  }
};
const copies = () => readdirSync(dir).filter((f) => f.startsWith("loge-copy."));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loge-jf-lock-"));
  mkdirSync(join(dir, "data"));
  dir = join(dir, "data");
  file = join(dir, "jellyfin.db");
});
afterEach(() => {
  rmSync(join(dir, ".."), { recursive: true, force: true });
  vi.unstubAllGlobals();
  setOwnImageForTest(undefined);
});

describe("a lock in Jellyfin's database", () => {
  it("goes when it is older than the last start, after a copy of the database with the lock in it", () => {
    database(TAKEN);
    const freed = freeLock(file, at("2026-01-31T03:32:00Z"), new Date("2026-01-31T03:35:00Z"));
    expect(freed).toEqual({ copy: join(dir, "loge-copy.20260131T033500"), taken: "2026-01-31T03:30:40.377Z" });
    expect(lockTaken(file)).toBeUndefined();
    expect(films()).toBe(500);
    const copy = join(dir, "loge-copy.20260131T033500", "jellyfin.db");
    expect(lockTaken(copy)).toBe(at("2026-01-31T03:30:40.377Z"));
    expect(films(copy)).toBe(500);
  });

  it("stays when it was taken after the last start: a large library takes its time", () => {
    database(TAKEN);
    expect(freeLock(file, at("2026-01-31T03:30:35Z"))).toBeUndefined();
    expect(lockTaken(file)).toBe(at("2026-01-31T03:30:40.377Z"));
    expect(copies()).toEqual([]);
  });

  it("is not there: nothing happens, also without the table or the database", () => {
    expect(freeLock(file, Date.now())).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    new DatabaseSync(file).close();
    expect(freeLock(file, Date.now())).toBeUndefined();
    rmSync(file);
    database();
    expect(freeLock(file, Date.now())).toBeUndefined();
    expect(copies()).toEqual([]);
  });

  it("stays while another process has the database open", async () => {
    database(TAKEN);
    const other = spawn(process.execPath, [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(process.argv[1]); db.prepare("SELECT count(*) FROM Films").get();
       console.log("open"); setInterval(() => db, 1000);`,
      file,
    ]);
    try {
      await once(other.stdout, "data");
      expect(() => freeLock(file, Date.now())).toThrow(/locked/);
      expect(lockTaken(file)).toBeDefined();
      expect(copies()).toEqual([]);
    } finally {
      other.kill("SIGKILL");
      await once(other, "exit");
    }
    expect(freeLock(file, Date.now())).toBeDefined();
  });
});

describe("Apply with a Jellyfin that waits for a lock", () => {
  /** Docker with Jellyfin's container; the helper's program runs here, on the test's folder. */
  const setup = (o: { started: string; adopted?: boolean; stops?: boolean; free?: () => unknown }) => {
    const did: string[] = [];
    const logs: string[] = [];
    const state = { Running: true, Status: "running", StartedAt: o.started };
    const docker = {
      inspect: async () => ({ Id: "jf", State: { ...state } }),
      stop: async () => {
        did.push("stop");
        state.Running = o.stops === false;
      },
      start: async () => {
        did.push("start");
        state.Running = true;
      },
      runOnce: async (_image: string, [, what, , before]: string[]) => {
        did.push(what as string);
        const answer =
          what === "free" ? (o.free?.() ?? freeLock(file, Date.parse(before as string))) : { taken: lockTaken(file) };
        return { code: 0, output: `${JSON.stringify(answer ?? {})}\n` };
      },
    };
    const ctx = {
      url: () => "http://jellyfin:8096",
      config: { adopt: o.adopted ? { jellyfin: { container: "mine" } } : {} },
      container: () => "jf",
      docker,
      log: (m: string) => logs.push(m),
    } as unknown as Ctx;
    setOwnImageForTest("sha256:loge");
    // Jellyfin answers once nothing is locked in its database and it was started again
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: did.at(-1) === "start" && !lockTaken(file) ? 401 : 503 })),
    );
    return { ctx, did, logs };
  };

  it("stops it, copies the database, removes the lock, starts it, and says where the copy is", async () => {
    database(TAKEN);
    const { ctx, did, logs } = setup({ started: "2026-01-31T03:32:05.1Z" });
    const said = await readyOrFreed(ctx, 5, 1000, 1);
    expect(did).toEqual(["look", "stop", "free", "start"]);
    expect(said).toContain("the volume loge-jellyfin-config, folder ");
    expect(said).toContain(copies()[0]);
    expect(logs.join("\n")).toContain("removed the lock of 2026-01-31T03:30:40.377Z");
    // readable in the log as well, not blackened like a key
    expect(scrubLog(logs.join("\n"), [])).toContain(copies()[0]);
    expect(scrub(said ?? "", [])).toBe(said);
  });

  it("leaves one alone that is still changing its database", async () => {
    database(TAKEN);
    const { ctx, did } = setup({ started: "2026-01-31T03:30:30Z" });
    await expect(readyOrFreed(ctx, 5, 20, 1)).rejects.toThrow(/still starting/);
    expect(did).toEqual(["look"]);
  });

  it("judges nothing by a clock that was set back, and touches no adopted Jellyfin", async () => {
    database(TAKEN);
    const ahead = setup({ started: new Date(Date.now() + 3_600_000).toISOString() });
    await expect(readyOrFreed(ahead.ctx, 5, 20, 1)).rejects.toThrow(/still starting/);
    expect(ahead.did).toEqual([]);
    const adopted = setup({ started: "2026-01-31T03:32:05Z", adopted: true });
    await expect(readyOrFreed(adopted.ctx, 5, 20, 1)).rejects.toThrow(/still starting/);
    expect(adopted.did).toEqual([]);
  });

  it("changes nothing when the container does not stop or the check fails, starts it again and says why", async () => {
    database(TAKEN);
    const runs = setup({ started: "2026-01-31T03:32:05Z", stops: false });
    await expect(readyOrFreed(runs.ctx, 5, 20, 1)).rejects.toThrow(/did not repair it: its container did not stop/);
    expect(runs.did).toEqual(["look", "stop", "start"]);
    const damaged = setup({ started: "2026-01-31T03:32:05Z", free: () => ({ error: "its database is damaged: x" }) });
    await expect(readyOrFreed(damaged.ctx, 5, 20, 1)).rejects.toThrow(/did not repair it: its database is damaged/);
    expect(damaged.did.at(-1)).toBe("start");
    expect(lockTaken(file)).toBeDefined();
  });

  it("names the copy when Jellyfin does not come up afterwards either", async () => {
    database(TAKEN);
    const { ctx } = setup({ started: "2026-01-31T03:32:05Z" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 503 })),
    );
    await expect(readyOrFreed(ctx, 5, 20, 1)).rejects.toThrow(/does not get on with it.*loge-copy\..*updates\.md/);
  });
});
