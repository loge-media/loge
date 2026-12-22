import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Config } from "../src/config.ts";
import { run } from "../src/engine.ts";
import { jobStates, runJob } from "../src/jobs.ts";
import { acquireRunLock, LockedError, lockHolder, STALE_MS } from "../src/lock.ts";
import type { Job } from "../src/plugins/types.ts";
import { Store } from "../src/secrets.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "loge-lock-"));

describe("run lock", () => {
  it("lets only one run in and names the holder", () => {
    const dir = tmp();
    const a = acquireRunLock(dir, "panel apply");
    let err: unknown;
    try {
      acquireRunLock(dir, "cli apply");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(LockedError);
    expect((err as LockedError).holder.owner).toBe("panel apply");
    expect((err as Error).message).toMatch(/^panel apply is running since \d\d:\d\d$/);
    expect(lockHolder(dir)?.owner).toBe("panel apply");
    a.release();
    expect(existsSync(join(dir, "run.lock"))).toBe(false);
    expect(lockHolder(dir)).toBeUndefined();
    acquireRunLock(dir, "cli apply").release();
  });

  it("takes over a lock whose heartbeat is too old", () => {
    const dir = tmp();
    const old = new Date(Date.now() - STALE_MS - 5000).toISOString();
    const dead = { owner: "cli apply", host: "gone", pid: 1, since: old, beat: old, token: "x" };
    writeFileSync(join(dir, "run.lock"), JSON.stringify(dead));
    expect(lockHolder(dir)).toBeUndefined();
    const lines: string[] = [];
    const l = acquireRunLock(dir, "panel apply", (m) => lines.push(m));
    expect(lockHolder(dir)?.owner).toBe("panel apply");
    expect(lines).toEqual(["taking over a stale run lock of cli apply on gone"]);
    // still fresh one second later with a fake clock, stale after a minute without beats
    expect(lockHolder(dir, Date.now() + 1000)).toBeDefined();
    expect(lockHolder(dir, Date.now() + STALE_MS + 5000)).toBeUndefined();
    l.release();
  });

  it("leaves a lock alone that someone else took over", () => {
    const dir = tmp();
    const l = acquireRunLock(dir, "job favourites");
    const now = new Date().toISOString();
    const other = JSON.stringify({ owner: "cli apply", host: "h", pid: 1, since: now, beat: now, token: "theirs" });
    writeFileSync(join(dir, "run.lock"), other);
    l.release();
    expect(readFileSync(join(dir, "run.lock"), "utf8")).toBe(other);
  });

  it("stops an engine run before it talks to Docker", async () => {
    const dir = tmp();
    const prev = process.env.DOCKER_SOCKET;
    process.env.DOCKER_SOCKET = join(dir, "no.sock"); // any Docker call would fail with ENOENT instead
    const l = acquireRunLock(dir, "cli apply");
    try {
      await expect(run(dir, {} as Config, () => {})).rejects.toThrow(LockedError);
    } finally {
      l.release();
      if (prev === undefined) delete process.env.DOCKER_SOCKET;
      else process.env.DOCKER_SOCKET = prev;
    }
  });

  it("skips a job while another run holds the lock, and tries again next time", async () => {
    const dir = tmp();
    const store = new Store(dir);
    let ran = false;
    const job: Job = {
      id: "favourites",
      title: "Keep favourites",
      everyMinutes: 60,
      needs: [],
      run: async () => {
        ran = true;
        return { status: "ok" };
      },
    };
    const l = acquireRunLock(dir, "panel apply");
    const s = await runJob(dir, store, job, () => {});
    l.release();
    expect(s.status).toBe("skipped");
    expect(s.detail).toMatch(/^panel apply is running since/);
    expect(ran).toBe(false);
    expect(jobStates(store).favourites).toBeUndefined();
  });
});
