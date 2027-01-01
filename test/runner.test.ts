import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LockedError } from "../src/lock.ts";
import { Runner, type RunSummary, recordCliRun, recoverInterruptedRun, seenAtStart } from "../src/panel/runner.ts";
import { Store } from "../src/secrets.ts";

const store = () => new Store(mkdtempSync(join(tmpdir(), "loge-runner-")));
const ok = { seconds: 1, failed: 0, changed: 2, results: [] };

describe("runs cut off by a restart", () => {
  it("leaves a marker while a run goes, which the next start turns into a failed last run", () => {
    const s = store();
    s.set("panel.lastRun", { ...ok, kind: "apply", at: "2026-11-01T10:00:00.000Z" });
    const id = new Runner(s).start("test", () => new Promise(() => {})); // never ends: the process "restarts" meanwhile
    const cur = s.get<{ id: string; kind: string; at: string }>("panel.currentRun");
    expect(cur?.kind).toBe("test");

    expect(recoverInterruptedRun(s)).toBe(true);
    const last = s.get<RunSummary>("panel.lastRun");
    // under its own id, so the page that started the run shows this result
    expect(last).toMatchObject({ id, kind: "test", at: cur?.at, failed: 1, changed: 0, seconds: 0 });
    expect(last?.results).toEqual([
      {
        service: "loge",
        step: "test",
        status: "failed",
        detail: expect.stringMatching(
          /^Loge was restarted while this run was going \(started .+ UTC\)\. Run Test again\.$/,
        ),
      },
    ]);
    expect(s.get("panel.currentRun")).toBeUndefined();
    expect(recoverInterruptedRun(s)).toBe(false);
  });

  it("keeps the result of a run that ended just before the restart", () => {
    const s = store();
    const result = { ...ok, id: "run-1", kind: "test", at: "2026-11-01T10:00:00.000Z" };
    s.set("panel.lastRun", result);
    s.set("panel.currentRun", { id: "run-1", kind: "test", at: "2026-11-01T09:59:00.000Z" });
    expect(recoverInterruptedRun(s)).toBe(false);
    expect(s.get("panel.lastRun")).toEqual(result);
    expect(s.get("panel.currentRun")).toBeUndefined();
  });

  it("removes the marker when a run ends, ok or failed", async () => {
    for (const job of [async () => ok, async () => Promise.reject(new Error("boom"))]) {
      const s = store();
      const r = new Runner(s);
      const done = new Promise<RunSummary | null>((res) => {
        r.start("apply", job);
        r.subscribe((e) => e.event === "done" && res(e.data));
      });
      const summary = await done;
      expect(summary?.source).toBe("panel");
      expect(s.get("panel.currentRun")).toBeUndefined();
      expect(recoverInterruptedRun(s)).toBe(false);
      expect(s.get<RunSummary>("panel.lastRun")).toEqual(summary);
    }
  });
});

describe("loge apply from the command line", () => {
  it("is stored as the last run, marked as such", () => {
    const s = store();
    recordCliRun(s, { ...ok, failed: 1 }, new Date("2026-11-18T05:00:00Z"));
    expect(s.get("panel.lastRun")).toEqual({
      ...ok,
      failed: 1,
      kind: "apply",
      source: "cli",
      at: "2026-11-18T05:00:00.000Z",
    });
    expect(s.get("panel.setupDone")).toBeUndefined();
  });
});

it("gives each run an id that its summary keeps, also for a run that throws", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loge-runner-"));
  try {
    const runner = new Runner(new Store(dir));
    const result = { seconds: 1, failed: 0, changed: 0, results: [] };
    const follow = (job: () => Promise<typeof result>) => {
      const id = runner.start("apply", job);
      expect(runner.id).toBe(id);
      return new Promise<{ id: string; summary: RunSummary | null }>((resolve) => {
        runner.subscribe((e) => e.event === "done" && resolve({ id, summary: e.data }));
      });
    };
    const first = await follow(async () => result);
    const second = await follow(async () => {
      throw new Error("broken");
    });
    expect(first.summary).toMatchObject({ id: first.id, failed: 0 });
    expect(second.summary).toMatchObject({ id: second.id, failed: 1 });
    expect(second.id).not.toBe(first.id);
    expect(runner.id).toBeUndefined();
    // what a page asks for after a dropped connection
    expect(runner.last()?.id).toBe(second.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("tells a page that comes late what the run is doing now, and forgets it with the run", async () => {
  const r = new Runner(store());
  let end = () => {};
  const wait = new Promise<void>((resolve) => {
    end = resolve;
  });
  const images = { stage: "images", ready: 1, total: 3, bytes: 5, loading: true } as const;
  r.start("apply", async (_log, progress) => {
    progress({ stage: "images", ready: 0, total: 3, bytes: 0, loading: false });
    progress(images);
    await wait;
    return ok;
  });
  const seen: unknown[] = [];
  const done = new Promise<RunSummary | null>((resolve) => {
    r.subscribe((e) => (e.event === "done" ? resolve(e.data) : e.event === "progress" && seen.push(e.data)));
  });
  expect(seen).toEqual([images]);
  end();
  // no part of the result
  expect(JSON.stringify(await done)).not.toContain("images");
  r.start("apply", async () => ok);
  r.subscribe((e) => e.event === "progress" && seen.push(e.data));
  expect(seen).toHaveLength(1);
});

describe("a state.json that cannot be written (#57)", () => {
  it("frees the run slot, tells the subscribers and keeps the result", async () => {
    const s = store();
    const r = new Runner(s);
    const full = new Error("ENOSPC: no space left on device");
    s.setAll = () => {
      throw full;
    };
    const run = () =>
      new Promise<RunSummary | null>((resolve) => {
        r.start("apply", async () => ok);
        r.subscribe((e) => e.event === "done" && resolve(e.data));
      });
    expect(await run()).toMatchObject({ kind: "apply", changed: 2 });
    expect(r.running).toBe(false);
    expect(r.last()).toMatchObject({ kind: "apply", changed: 2 });
    expect(r.lastApply()).toMatchObject({ kind: "apply", changed: 2 });
    expect(await run()).toMatchObject({ kind: "apply" });
  });
});

describe("the last run when two runs met", () => {
  const lockStep = {
    service: "loge",
    step: "lock",
    status: "failed" as const,
    detail: "another run took over the run lock (cli apply on elsewhere); this run stopped",
  };
  const lost = { seconds: 9, failed: 1, changed: 1, results: [lockStep] };
  const good = { ...ok, results: [] };
  const bad = {
    seconds: 3,
    failed: 1,
    changed: 0,
    results: [{ service: "app", step: "x", status: "failed" as const }],
  };
  /** Start a panel run whose job gets `during`, and resolve its summary when it ends. */
  type Result = Omit<RunSummary, "id" | "kind" | "at" | "source" | "rev">;
  const panel = (s: Store, kind: string, during: (end: (r: Result) => void) => void) => {
    const r = new Runner(s);
    return new Promise<RunSummary | null>((res) => {
      r.start(kind, () => new Promise((end) => during(end)));
      r.subscribe((e) => e.event === "done" && res(e.data));
    });
  };

  it("A: the panel Apply loses its lock to loge apply and ends first; the CLI's result follows it", async () => {
    const s = store();
    let cliSeen: ReturnType<typeof seenAtStart> | undefined;
    const summary = await panel(s, "apply", (end) => {
      cliSeen = seenAtStart(s); // loge apply starts and takes the lock over
      end(lost);
    });
    expect(summary).toMatchObject({ failed: 1 });
    expect(s.get<RunSummary>("panel.lastRun")).toMatchObject({ source: "panel", failed: 1 });
    recordCliRun(s, good, new Date(), cliSeen); // then it ends well
    expect(s.get<RunSummary>("panel.lastRun")).toMatchObject({ source: "cli", failed: 0 });
    expect(s.get<RunSummary>("panel.lastApply")).toMatchObject({ source: "cli", failed: 0 });
  });

  it("the run that took the lock over ends first: the stopped one does not overwrite it", async () => {
    const s = store();
    s.set("panel.lastRun", { ...ok, id: "older", kind: "apply", at: "2026-11-01T10:00:00.000Z" });
    const summary = await panel(s, "apply", (end) => {
      recordCliRun(s, bad, new Date(), seenAtStart(s)); // took the lock over, and ended with a failure of its own
      end(lost);
    });
    expect(summary).toMatchObject({ failed: 1, changed: 1 }); // its own page still gets it
    expect(s.get<RunSummary>("panel.lastRun")).toMatchObject({ source: "cli", results: bad.results });
    expect(s.get<RunSummary>("panel.lastApply")).toMatchObject({ source: "cli", results: bad.results });
    expect(s.get("panel.currentRun")).toBeUndefined();
  });

  it("a run that never got the lock is no stopped run: its refusal is saved like any result", async () => {
    const s = store();
    const summary = await panel(s, "apply", () => {
      recordCliRun(s, good, new Date(), seenAtStart(s));
      throw new LockedError({ owner: "cli apply", host: "h", pid: 1, since: "", beat: "", token: "x" });
    });
    expect(summary?.results).toEqual([
      { service: "loge", step: "apply", status: "failed", detail: expect.any(String) },
    ]);
    expect(s.get<RunSummary>("panel.lastRun")).toMatchObject({ source: "panel", failed: 1 });
  });

  it("B: loge apply starts while a final test probes playback and ends after it; its result is saved", async () => {
    const s = store();
    let cliSeen: ReturnType<typeof seenAtStart> | undefined;
    await panel(s, "test", (end) => {
      cliSeen = seenAtStart(s); // the test gave its lock back before the probe
      end(good);
    });
    expect(s.get<RunSummary>("panel.lastRun")).toMatchObject({ kind: "test" });
    recordCliRun(s, bad, new Date(), cliSeen);
    expect(s.get<RunSummary>("panel.lastRun")).toMatchObject({ source: "cli", failed: 1 });
  });

  it("C: loge apply runs whole during the probe; the final test's result that ends after it is saved", async () => {
    const s = store();
    await panel(s, "test", (end) => {
      const seen = seenAtStart(s);
      recordCliRun(s, good, new Date(), seen);
      end(bad);
    });
    expect(s.get<RunSummary>("panel.lastRun")).toMatchObject({ kind: "test", failed: 1 });
  });
});
