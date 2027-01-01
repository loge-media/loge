import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import type { Ctx } from "../src/ctx.ts";
import { due, jobStates, nextRun, runJob, startJobs } from "../src/jobs.ts";
import type { Job } from "../src/plugins/types.ts";
import { Store } from "../src/secrets.ts";

const job: Job = { id: "probe", title: "Probe", everyMinutes: 60, needs: [], run: async () => ({ status: "ok" }) };

describe("job setup failures", () => {
  let dir: string;
  const socket = process.env.DOCKER_SOCKET;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "loge-jobs-"));
    process.env.DOCKER_SOCKET = join(dir, "nothing-listens.sock");
  });
  afterEach(() => {
    if (socket === undefined) delete process.env.DOCKER_SOCKET;
    else process.env.DOCKER_SOCKET = socket;
  });

  it("records an unreachable Docker daemon as a failed job instead of throwing", async () => {
    writeFileSync(
      join(dir, "loge.yaml"),
      stringify({ version: 1, storage: { media: "/m", downloads: "/m/dl" }, admin: { passwordFile: "/x" } }),
    );
    const store = new Store(dir);
    const s = await runJob(dir, store, job, () => {});
    expect(s.status).toBe("failed");
    expect(s.detail).toContain("nothing-listens.sock");
    expect(jobStates(store).probe).toEqual(s);
  });

  it("records a loge.yaml that does not parse as a failed job", async () => {
    writeFileSync(join(dir, "loge.yaml"), "version: [1\n");
    const store = new Store(dir);
    const s = await runJob(dir, store, job, () => {});
    expect(s.status).toBe("failed");
    expect(s.detail).toBeTruthy();
    expect(jobStates(store).probe?.status).toBe("failed");
  });
});

describe("the schedule after the clock was moved back (#62)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["an hour ahead: due at the next tick", 60 * 60_000, true],
    ["half a minute ahead: waits its interval", 30_000, false],
    ["just run: waits its interval", -60_000, false],
  ])("%s", async (_what, ahead, runs) => {
    const dir = mkdtempSync(join(tmpdir(), "loge-jobs-"));
    writeFileSync(
      join(dir, "loge.yaml"),
      stringify({
        version: 1,
        mode: "hybrid",
        storage: { media: "/m", downloads: "/m/dl" },
        admin: { passwordFile: "/x" },
        plugins: ["core", "downloads", "streaming", "favourites"],
        sources: {
          debrid: { provider: "example", keyFile: join(dir, "debrid.key") },
          indexers: ["example-indexer"],
          streamAddons: ["example-addon"],
        },
      }),
    );
    const id = "favourites";
    const store = new Store(dir);
    const start = Date.now();
    const before = { at: new Date(start + ahead).toISOString(), status: "ok" };
    store.set("panel.setupDone", true);
    store.set("jobs", { [id]: before });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    // the job's own work is not the point: no service to talk to, so a run ends as failed or skipped
    const ctx = vi.fn(async () => {
      throw new Error("no services here");
    });
    const stop = startJobs(dir, store, () => false, ctx);
    vi.advanceTimersByTime(60_000);
    vi.useRealTimers();
    if (runs) {
      await vi.waitFor(() => expect(jobStates(store)[id]?.status).toBe("failed"));
      expect(Math.abs(Date.parse(jobStates(store)[id]?.at ?? "") - start)).toBeLessThan(30_000);
    } else {
      await new Promise((r) => setTimeout(r, 50));
      expect(jobStates(store)[id]).toEqual(before);
    }
    stop();
  });
});

describe("right after a run", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-jobs-"));
    writeFileSync(
      join(dir, "loge.yaml"),
      stringify({
        version: 1,
        mode: "download",
        storage: { media: "/m", downloads: "/m/dl" },
        admin: { passwordFile: "/x" },
        plugins: ["core", "downloads"],
      }),
    );
    const store = new Store(dir);
    store.set("panel.setupDone", true);
    return { dir, store };
  };
  const id = "first-imports";
  const noServices = async () => {
    throw new Error("no services here");
  };
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the jobs start at once: the first films are not to wait for the next minute", async () => {
    const { dir, store } = setup();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let busy = true;
    const stop = startJobs(dir, store, () => busy, noServices);
    vi.advanceTimersByTime(5_000);
    expect(jobStates(store)[id]).toBeUndefined();
    busy = false;
    vi.advanceTimersByTime(1_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(jobStates(store)[id]?.status).toBe("failed"));
    stop();
  });

  it("without a run nothing starts before its minute", async () => {
    const { dir, store } = setup();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const stop = startJobs(dir, store, () => false, noServices);
    vi.advanceTimersByTime(59_000);
    vi.useRealTimers();
    await new Promise((r) => setTimeout(r, 50));
    expect(jobStates(store)).toEqual({});
    stop();
  });

  it("one that was skipped as its services were missing tries again; the others keep their interval", async () => {
    const { dir, store } = setup();
    const at = new Date().toISOString();
    const kept = { at, status: "ok" };
    store.set("jobs", { [id]: { at, status: "skipped", detail: "missing: jellyfin" }, "download-health": kept });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let busy = true;
    const stop = startJobs(dir, store, () => busy, noServices);
    vi.advanceTimersByTime(1_000);
    busy = false;
    vi.advanceTimersByTime(1_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(jobStates(store)["settings-backup"]?.status).toBe("failed"));
    await vi.waitFor(() => expect(jobStates(store)[id]?.status).toBe("failed"));
    expect(jobStates(store)["download-health"]).toEqual(kept);
    stop();
  });
});

describe("a job that hangs (#84)", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-jobs-"));
    writeFileSync(
      join(dir, "loge.yaml"),
      stringify({ version: 1, storage: { media: "/m", downloads: "/m/dl" }, admin: { passwordFile: "/x" } }),
    );
    return { dir, store: new Store(dir) };
  };
  const ctx = async () => ({ container: () => ({}) }) as unknown as Ctx;

  it("fails at its deadline, frees the run lock, and is not started twice while it lingers", async () => {
    const { dir, store } = setup();
    let end: (o: { status: "ok" }) => void = () => {};
    let runs = 0;
    const hung: Job = {
      ...job,
      id: "hung",
      timeoutMinutes: 0.05 / 60,
      run: () => {
        runs++;
        return new Promise((r) => {
          end = r;
        });
      },
    };
    const s = await runJob(dir, store, hung, () => {}, ctx);
    expect(s).toMatchObject({ status: "failed", detail: expect.stringMatching(/^timed out after /) });
    expect(jobStates(store).hung).toEqual(s);
    expect(existsSync(join(dir, "run.lock"))).toBe(false);
    // other jobs go on, this one waits for the first to end
    expect((await runJob(dir, store, job, () => {}, ctx)).status).toBe("ok");
    expect(await runJob(dir, store, hung, () => {}, ctx)).toMatchObject({
      status: "skipped",
      detail: "already running",
    });
    expect(runs).toBe(1);
    end({ status: "ok" });
    await new Promise((r) => setTimeout(r, 0));
    expect(jobStates(store).hung).toEqual(s); // the late end does not hide the timeout
    await runJob(dir, store, hung, () => {}, ctx);
    expect(runs).toBe(2);
  });

  it("counts a hang before the job itself, and swallows a late error", async () => {
    const { dir, store } = setup();
    let fail: (e: Error) => void = () => {};
    const s = await runJob(
      dir,
      store,
      { ...job, id: "slow-ctx", timeoutMinutes: 0.02 / 60 },
      () => {},
      () =>
        new Promise((_, no) => {
          fail = no;
        }),
    );
    expect(s.status).toBe("failed");
    fail(new Error("late")); // vitest fails on an unhandled rejection
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe("a job skipped for a missing service", () => {
  it("is stored, and not taken for one the run lock kept out (#23)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-jobs-"));
    writeFileSync(
      join(dir, "loge.yaml"),
      stringify({ version: 1, storage: { media: "/m", downloads: "/m/dl" }, admin: { passwordFile: "/x" } }),
    );
    const store = new Store(dir);
    const ctx = async () => ({ container: () => undefined }) as unknown as Ctx;
    const s = await runJob(dir, store, { ...job, needs: ["jellyfin"] }, () => {}, ctx);
    expect(s).toEqual({ at: expect.any(String), status: "skipped", detail: "missing: jellyfin" });
    expect(jobStates(store).probe).toEqual(s);
  });
});

describe("the next try after a failure (#19)", () => {
  const min = (n: number) => n * 60_000;
  const now = Date.parse("2026-01-02T12:00:00.000Z");
  const last = (more: object) => ({ at: new Date(now).toISOString(), status: "failed" as const, ...more });
  const after = (everyMinutes: number, state: Parameters<typeof nextRun>[1]) =>
    (nextRun({ everyMinutes }, state) - now) / min(1);

  it.each([
    ["ok: its interval", 1440, { status: "ok" as const }, 1440],
    ["skipped: its interval", 1440, { status: "skipped" as const }, 1440],
    ["one failure", 1440, { failures: 1 }, 15],
    ["one from an older version, without a count", 1440, {}, 15],
    ["two", 1440, { failures: 2 }, 30],
    ["three", 1440, { failures: 3 }, 60],
    ["many: never later than the interval", 1440, { failures: 400 }, 1440],
    ["a job that runs more often than that", 5, { failures: 1 }, 5],
  ])("%s", (_, every, state, minutes) => {
    expect(after(every, last(state))).toBe(minutes);
    const job = { everyMinutes: every };
    expect(due(job, last(state), now + min(minutes) - 1)).toBe(false);
    expect(due(job, last(state), now + min(minutes))).toBe(true);
  });

  it("is at once without a result, or with one from the future", () => {
    expect(due({ everyMinutes: 60 }, undefined, now)).toBe(true);
    expect(due({ everyMinutes: 60 }, last({ at: new Date(now + min(90)).toISOString() }), now)).toBe(true);
  });

  it("counts the failures in a row; a success or a skip ends the row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-jobs-"));
    writeFileSync(join(dir, "loge.yaml"), stringify({ version: 1, storage: { media: "/m", downloads: "/m/dl" } }));
    const store = new Store(dir);
    const ctx = async () => ({ container: () => ({}) }) as unknown as Ctx;
    const seen: (number | undefined)[] = [];
    for (const status of ["failed", "failed", "ok", "failed", "skipped", "failed"] as const) {
      const run = async () => {
        if (status === "failed") throw new Error("no");
        return { status };
      };
      await runJob(dir, store, { ...job, run }, () => {}, ctx);
      seen.push(jobStates(store).probe?.failures);
    }
    expect(seen).toEqual([1, 2, undefined, 1, undefined, 1]);
  });
});
