import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../src/ctx.ts";
import { repairDatabase } from "../src/desktop/services.ts";
import { lockIn, orphaned, restore } from "../src/jellyfin-lock.ts";
import { setOwnImageForTest } from "../src/own-image.ts";
import { scrub, scrubLog } from "../src/scrub.ts";
import { readyOrRestored } from "../src/wire/jellyfin.ts";

const LOCK = "2026-01-31 03:30:40.3772415+00:00";
const NAME = "loge-copy.20260131T033500";
let dir: string;
let file: string;
const own = (name: string) => join(dir, "SQLiteBackups", `${name}_jellyfin.db`);

const sql = (path: string, run: string) => {
  const db = new DatabaseSync(path);
  db.exec(run);
  db.close();
};
const films = (path = file) => {
  const db = new DatabaseSync(path);
  try {
    return (db.prepare("SELECT count(*) n FROM Films").get() as { n: number }).n;
  } finally {
    db.close();
  }
};
/** half of a change, as Jellyfin leaves it: a column that the next try stumbles over */
const half = (path = file) => {
  const db = new DatabaseSync(path);
  try {
    return (db.prepare("SELECT count(*) n FROM pragma_table_info('Films') WHERE name = 'Half'").get() as { n: number })
      .n;
  } finally {
    db.close();
  }
};

/** A start of Jellyfin that copies its database, and is cut off in the middle of the change. */
function cutOff() {
  sql(
    file,
    `PRAGMA journal_mode = WAL; CREATE TABLE "__EFMigrationsLock" ("Id" INTEGER PRIMARY KEY, "Timestamp" TEXT NOT NULL);
     CREATE TABLE Films (Name TEXT); INSERT INTO Films VALUES ('a'), ('b'), ('c')`,
  );
  mkdirSync(join(dir, "SQLiteBackups"));
  copyFileSync(file, own("20260131033036"));
  sql(file, `INSERT INTO "__EFMigrationsLock" VALUES (1, '${LOCK}'); ALTER TABLE Films ADD COLUMN Half TEXT`);
}
/** The next start: copies the database as well, and waits for the lock. */
const nextStart = () => copyFileSync(file, own("20260131033210"));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loge-jellyfin-lock-"));
  file = join(dir, "jellyfin.db");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  setOwnImageForTest(undefined);
  vi.unstubAllGlobals();
});

describe("a lock that a cut-off Jellyfin left in its database", () => {
  it("is known for one only once a later start has found it, whatever the clock says", () => {
    expect(orphaned(file)).toBeUndefined(); // no database yet
    cutOff();
    expect(lockIn(file)).toBe(LOCK);
    expect(orphaned(file)).toBeUndefined(); // could be a change that is still going on
    writeFileSync(own("20260131033210"), readFileSync(file).subarray(0, 5000)); // its copy is still being written
    expect(orphaned(file)).toBeUndefined();
    nextStart();
    expect(orphaned(file)).toBe(LOCK);
  });

  it("goes with the half change: Jellyfin's copy from before is back, and the database as it was is kept", () => {
    cutOff();
    nextStart();
    expect(restore(file, NAME)).toEqual({ kept: join(dir, NAME), from: own("20260131033036") });
    expect([lockIn(file), films(), half()]).toEqual([undefined, 3, 0]);
    const kept = join(dir, NAME, "jellyfin.db");
    expect([lockIn(kept), films(kept), half(kept)]).toEqual([LOCK, 3, 1]);
    expect(readdirSync(dir).sort()).toEqual(["SQLiteBackups", "jellyfin.db", NAME].sort());
    expect(readdirSync(join(dir, "SQLiteBackups"))).toHaveLength(2);
    expect(restore(file, NAME)).toBeUndefined();
  });

  it("keeps what was only in the -wal, and leaves nothing of it beside the copy that is put back", async () => {
    cutOff();
    // a writer that is killed: its last change is in the -wal alone
    const writer = spawn(process.execPath, [
      "--input-type=module",
      "-e",
      `import { DatabaseSync } from "node:sqlite"; const d = new DatabaseSync(${JSON.stringify(file)});
       d.exec("INSERT INTO Films (Name) VALUES ('late')"); console.log("in"); setInterval(() => d, 1000);`,
    ]);
    await once(writer.stdout, "data");
    writer.kill("SIGKILL");
    await once(writer, "exit");
    expect(existsSync(`${file}-wal`)).toBe(true);
    restore(file, NAME);
    // SQLite leaves the emptied one where it is, since the file it belonged to has moved
    expect(existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0).toBe(0);
    expect([films(), films(join(dir, NAME, "jellyfin.db"))]).toEqual([3, 4]);
  });

  it("changes nothing without a good copy from before the change", () => {
    cutOff();
    nextStart();
    const refuses = (why: RegExp) => {
      expect(() => restore(file, NAME)).toThrow(why);
      expect([lockIn(file), half(), existsSync(join(dir, NAME)), existsSync(`${file}.loge-next`)]).toEqual([
        LOCK,
        1,
        false,
        false,
      ]);
    };
    const good = readFileSync(own("20260131033036"));
    rmSync(own("20260131033036"));
    refuses(/no copy/);
    writeFileSync(own("20260129033036"), good); // of a start two days earlier
    refuses(/no copy/);
    writeFileSync(own("20260131033036"), good);
    truncateSync(own("20260131033036"), 5000); // cut off itself
    refuses(/no copy|damaged/);
    // the clock was set back between the copy and the lock: an older copy must not pass for the right one
    writeFileSync(own("20260131033036"), good);
    writeFileSync(own("20260131033100"), good);
    refuses(/no copy/);
  });

  it("never touches a folder that is there already", () => {
    cutOff();
    mkdirSync(join(dir, NAME));
    writeFileSync(join(dir, NAME, "jellyfin.db"), "from an earlier repair");
    expect(() => restore(file, NAME)).toThrow(/EEXIST/);
    expect(readFileSync(join(dir, NAME, "jellyfin.db"), "utf8")).toBe("from an earlier repair");
    expect([lockIn(file), half(), existsSync(`${file}.loge-next`)]).toEqual([LOCK, 1, false]);
  });

  it("changes nothing while another process has the database open", async () => {
    cutOff();
    const other = spawn(process.execPath, [
      "--input-type=module",
      "-e",
      `import { DatabaseSync } from "node:sqlite"; const d = new DatabaseSync(${JSON.stringify(file)});
       d.prepare("SELECT count(*) FROM Films").get(); console.log("open"); setInterval(() => d, 1000);`,
    ]);
    try {
      await once(other.stdout, "data");
      expect(() => restore(file, NAME)).toThrow(/locked|in use/);
      expect([lockIn(file), half(), existsSync(join(dir, NAME))]).toEqual([LOCK, 1, false]);
    } finally {
      other.kill("SIGKILL");
      await once(other, "exit");
    }
    expect(restore(file, NAME)).toBeDefined();
  });

  it("is looked for by Loge Desktop before each start, which says why when it cannot be repaired", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    repairDatabase(file); // the first start of all
    writeFileSync(file, "no database at all, but that is for Jellyfin to say");
    repairDatabase(file);
    rmSync(file);
    expect(log).not.toHaveBeenCalled();
    cutOff();
    repairDatabase(file);
    expect([lockIn(file), half()]).toEqual([undefined, 0]);
    expect(log.mock.calls[0]?.[0]).toContain(join(dir, "loge-copy."));
    sql(file, `INSERT INTO "__EFMigrationsLock" VALUES (1, '${LOCK}')`);
    rmSync(join(dir, "SQLiteBackups"), { recursive: true });
    expect(() => repairDatabase(file)).toThrow(/cut off.*could not repair it: there is no copy.*jellyfin\.db/);
    log.mockRestore();
  });
});

describe("Apply with a Jellyfin that waits for a lock", () => {
  type Helper = { code: number; output: string };
  /** Docker with Jellyfin's container; the helper's program runs here, on the test's folder. */
  const setup = (
    o: {
      adopted?: boolean;
      stops?: boolean;
      starts?: boolean;
      helper?: (what: string, name: string) => Helper | undefined;
    } = {},
  ) => {
    const did: string[] = [];
    const logs: string[] = [];
    let running = true;
    const answer = (what: string, name: string) => {
      try {
        return what === "restore" ? (restore(file, name) ?? {}) : { lock: lockIn(file), orphaned: orphaned(file) };
      } catch (e) {
        return { error: (e as Error).message };
      }
    };
    const ctx = {
      url: () => "http://jellyfin:8096",
      config: { adopt: o.adopted ? { jellyfin: { container: "mine" } } : {} },
      container: () => "jf",
      log: (m: string) => logs.push(m),
      docker: {
        inspect: async () => ({ Id: "jf", State: { Running: running, Status: "" } }),
        stop: async () => {
          did.push("stop");
          running = o.stops === false;
        },
        start: async () => {
          did.push("start");
          if (o.starts === false) throw new Error("port is taken");
          running = true;
        },
        runOnce: async (_image: string, [, what = "", , name = ""]: string[]) => {
          did.push(what);
          return o.helper?.(what, name) ?? { code: 0, output: `${JSON.stringify(answer(what, name))}\n` };
        },
      },
    } as unknown as Ctx;
    setOwnImageForTest("sha256:loge");
    // Jellyfin answers once no lock and no half change is in its database and it was started again
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: did.at(-1) === "start" && !lockIn(file) && !half() ? 401 : 503 })),
    );
    return { ctx, did, logs };
  };
  const folders = () => readdirSync(dir).filter((f) => f.startsWith("loge-copy."));

  it("stops it, puts its copy back, starts it, and says where the database as it was is", async () => {
    cutOff();
    nextStart();
    const { ctx, did, logs } = setup();
    const said = await readyOrRestored(ctx, 5, 1000, 1);
    expect(did).toEqual(["look", "stop", "restore", "start"]);
    expect(said).toContain(`the volume loge-jellyfin-config, folder data/${folders()[0]}`);
    // readable in the log as well, not blackened like a key
    expect(scrubLog(logs.join("\n"), [])).toContain(folders()[0]);
    expect(scrub(said ?? "", [])).toBe(said);
  });

  it("leaves a change alone that is still going on, for as long as it waits", async () => {
    cutOff();
    const { ctx, did } = setup();
    await expect(readyOrRestored(ctx, 5, 20, 1)).rejects.toThrow(/still starting/);
    expect(new Set(did)).toEqual(new Set(["look"]));
    expect(did.length).toBeGreaterThan(1); // a later start may still be making its copy at the first look
  });

  it("does not touch an adopted Jellyfin", async () => {
    cutOff();
    nextStart();
    const { ctx, did } = setup({ adopted: true });
    await expect(readyOrRestored(ctx, 5, 20, 1)).rejects.toThrow(/still starting/);
    expect(did).toEqual([]);
  });

  it("starts it again and says why when it cannot repair it", async () => {
    cutOff();
    nextStart();
    const runs = setup({ stops: false });
    await expect(readyOrRestored(runs.ctx, 5, 20, 1)).rejects.toThrow(
      /could not repair it: its container did not stop/,
    );
    expect(runs.did).toEqual(["look", "stop", "start"]);
    rmSync(own("20260131033036"));
    const none = setup();
    await expect(readyOrRestored(none.ctx, 5, 20, 1)).rejects.toThrow(/no copy.*updates\.md/);
    expect(none.did.at(-1)).toBe("start");
    expect([lockIn(file), folders()]).toEqual([LOCK, []]);
  });

  it("names the folder also when the helper dies without an answer or Jellyfin does not start again", async () => {
    cutOff();
    nextStart();
    const lost = setup({ helper: (what) => (what === "restore" ? { code: 137, output: "" } : undefined) });
    await expect(readyOrRestored(lost.ctx, 5, 20, 1)).rejects.toThrow(
      /without a result \(137\).*folder data\/loge-copy\./,
    );
    expect(lost.did.at(-1)).toBe("start");
    const down = setup({ starts: false });
    await expect(readyOrRestored(down.ctx, 5, 20, 1)).rejects.toThrow(
      /repaired that, but Jellyfin did not start again: port.*folder data\/loge-copy\./,
    );
  });

  it("looks at the database when the helper dies after it was done", async () => {
    cutOff();
    nextStart();
    const { ctx, did } = setup({
      helper: (what, name) => {
        if (what !== "restore") return undefined;
        restore(file, name);
        return { code: 137, output: "" };
      },
    });
    expect(await readyOrRestored(ctx, 5, 1000, 1)).toContain(`folder data/${folders()[0]}`);
    expect(did).toEqual(["look", "stop", "restore", "look", "start"]);
  });

  it("names the folder when Jellyfin does not come up afterwards either", async () => {
    cutOff();
    nextStart();
    const { ctx } = setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 503 })),
    );
    await expect(readyOrRestored(ctx, 5, 20, 1)).rejects.toThrow(/does not start either.*folder data\/loge-copy\./);
  });
});
