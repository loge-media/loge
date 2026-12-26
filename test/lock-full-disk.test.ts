// A disk without room lets a file be made but not written: such an empty run lock must not stay.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { acquireRunLock } from "../src/lock.ts";

const disk = vi.hoisted(() => ({ full: false }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
    if (disk.full) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    return fs.writeFileSync(...args);
  }) as typeof fs.writeFileSync;
  return { ...fs, default: { ...fs, writeFileSync }, writeFileSync };
});

it("leaves no lock behind that keeps the next run out", () => {
  const dir = mkdtempSync(join(tmpdir(), "loge-lock-full-"));
  disk.full = true;
  expect(() => acquireRunLock(dir, "job settings-backup")).toThrow("ENOSPC");
  expect(existsSync(join(dir, "run.lock"))).toBe(false);
  disk.full = false;
  acquireRunLock(dir, "cli apply").release();
});
