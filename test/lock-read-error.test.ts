// A run lock file that cannot be read for a moment (EIO, EACCES, ESTALE on a NAS) is not a takeover.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { acquireRunLock, BEAT_MS } from "../src/lock.ts";

const broken = vi.hoisted(() => ({ on: false }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) => {
    if (broken.on && String(path).endsWith("run.lock"))
      throw Object.assign(new Error("EIO: i/o error, open 'run.lock'"), { code: "EIO" });
    return (fs.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.readFileSync;
  return { ...fs, default: { ...fs, readFileSync }, readFileSync };
});

afterEach(() => {
  broken.on = false;
  vi.useRealTimers();
});

it("goes on, and keeps beating, while the lock file cannot be read for a moment", () => {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), "loge-lock-eio-"));
  const lines: string[] = [];
  const l = acquireRunLock(dir, "panel apply", (m) => lines.push(m));
  const beat = () => (JSON.parse(readFileSync(join(dir, "run.lock"), "utf8")) as { beat: string }).beat;
  broken.on = true;
  expect(() => l.check()).not.toThrow();
  vi.advanceTimersByTime(BEAT_MS + 1); // a beat that cannot read the file
  expect(lines).toEqual([
    "run lock: cannot read it (EIO: i/o error, open 'run.lock'); going on",
    "run lock: cannot read it (EIO: i/o error, open 'run.lock'); trying again at the next beat",
  ]);
  broken.on = false;
  const before = beat();
  vi.advanceTimersByTime(BEAT_MS + 1); // the heartbeat did not stop for good
  expect(beat()).not.toBe(before);
  expect(() => l.check()).not.toThrow();
  l.release();
});

it("refuses instead of looping for ever when an existing lock file cannot be read", () => {
  const dir = mkdtempSync(join(tmpdir(), "loge-lock-eio-"));
  writeFileSync(join(dir, "run.lock"), "{}");
  broken.on = true;
  expect(() => acquireRunLock(dir, "cli apply")).toThrow(
    /^cannot read the run lock .+run\.lock \(EIO\): give it to the user Loge runs as, or remove it while no Apply/,
  );
});
