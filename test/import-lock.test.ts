// An import whose run lock was taken over (it looked stale) puts nothing in place.
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { exportBundle, importBundle } from "../src/backup.ts";
import { LockLostError } from "../src/lock.ts";

const lost = vi.hoisted(() => ({ on: false }));
vi.mock("../src/lock.ts", async (original) => {
  const lock = await original<typeof import("../src/lock.ts")>();
  return {
    ...lock,
    acquireRunLock: (...args: Parameters<typeof lock.acquireRunLock>) => {
      const l = lock.acquireRunLock(...args);
      return {
        release: l.release,
        check: () => {
          if (lost.on) throw new lock.LockLostError(undefined);
          l.check();
        },
      };
    },
  };
});

it("stops before it renames the staged files into place", () => {
  const from = mkdtempSync(join(tmpdir(), "loge-import-lock-"));
  writeFileSync(join(from, "loge.yaml"), "version: 1\n");
  const { path } = exportBundle(from);
  const to = mkdtempSync(join(tmpdir(), "loge-import-lock-"));
  lost.on = true;
  try {
    expect(() => importBundle(to, path)).toThrow(LockLostError);
  } finally {
    lost.on = false;
  }
  expect(existsSync(join(to, "loge.yaml"))).toBe(false);
  expect(readdirSync(to)).toEqual([]); // no staging folder and no lock left
  importBundle(to, path); // the same import goes through once the lock is its own
  expect(existsSync(join(to, "loge.yaml"))).toBe(true);
});
