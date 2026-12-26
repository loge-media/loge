import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import type { Config } from "../src/config.ts";
import type { Ctx } from "../src/ctx.ts";
import { run } from "../src/engine.ts";
import { jobStates, runJob } from "../src/jobs.ts";
import { acquireRunLock, BEAT_MS, LockedError, LockLostError, lockHolder, STALE_MS } from "../src/lock.ts";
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

  for (const [sig, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)
    it(`is released right away when ${sig} ends a CLI command`, async () => {
      const dir = tmp();
      const fixture = join(import.meta.dirname, "fakes", "lock-signal.ts");
      const p = spawn(process.execPath, [fixture, dir], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      p.stderr.on("data", (b: Buffer) => (err += b.toString()));
      await new Promise<void>((resolve, reject) => {
        p.stdout.on("data", (b: Buffer) => {
          out += b.toString();
          if (out.includes("ready")) resolve();
        });
        p.on("exit", () => reject(new Error(`fixture ended early: ${err}`)));
      });
      expect(lockHolder(dir)?.owner).toBe("cli apply");
      const exited = new Promise<number | null>((r) => p.on("exit", (c) => r(c)));
      p.kill(sig);
      expect(await exited).toBe(code);
      expect(existsSync(join(dir, "run.lock"))).toBe(false);
      expect(err).toContain("interrupted: run lock released");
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

  it("tells the run that lost its lock to a takeover, and leaves the new holder's file", () => {
    vi.useFakeTimers();
    try {
      const dir = tmp();
      const lines: string[] = [];
      const l = acquireRunLock(dir, "panel apply", (m) => lines.push(m));
      l.check(); // ours: nothing thrown
      const other = takeover(dir);
      vi.advanceTimersByTime(BEAT_MS + 1);
      expect(lines).toEqual(["run lock taken over by cli apply on elsewhere; this run stops at the next step"]);
      let err: unknown;
      try {
        l.check();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(LockLostError);
      expect((err as LockLostError).holder?.owner).toBe("cli apply");
      expect((err as Error).message).toBe(
        "another run took over the run lock (cli apply on elsewhere); this run stopped",
      );
      l.release();
      expect(readFileSync(join(dir, "run.lock"), "utf8")).toBe(other);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a job whose lock was taken over while it ran", async () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "loge.yaml"),
      stringify({ version: 1, storage: { media: "/m", downloads: "/m/dl" }, admin: { passwordFile: "/x" } }),
    );
    const store = new Store(dir);
    const job: Job = {
      id: "favourites",
      title: "Keep favourites",
      everyMinutes: 60,
      needs: [],
      run: async () => {
        takeover(dir);
        return { status: "done" };
      },
    };
    const ctx = async () => ({ container: () => ({}) }) as unknown as Ctx;
    const s = await runJob(dir, store, job, () => {}, ctx);
    expect(s).toMatchObject({ status: "failed", detail: expect.stringMatching(/^another run took over the run lock/) });
    expect(jobStates(store).favourites).toEqual(s);
    expect(lockHolder(dir)?.owner).toBe("cli apply");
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
    expect(s.locked).toBe(true); // how `loge job` tells it from a job with nothing to do (#23)
    expect(ran).toBe(false);
    expect(jobStates(store).favourites).toBeUndefined();
  });
});

/** What a takeover does: another run's lock with a fresh beat. Returns the file's content. */
function takeover(dir: string): string {
  const now = new Date().toISOString();
  const other = JSON.stringify({
    owner: "cli apply",
    host: "elsewhere",
    pid: 1,
    since: now,
    beat: now,
    token: "theirs",
  });
  writeFileSync(join(dir, "run.lock"), other);
  return other;
}
