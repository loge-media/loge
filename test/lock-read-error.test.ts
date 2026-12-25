// A run lock file that cannot be read for a moment (EIO, EACCES, ESTALE on a NAS) is not a takeover.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { Docker } from "../src/docker.ts";
import { diagnose } from "../src/doctor.ts";
import { acquireRunLock, BEAT_MS, lockHolder, lockProblem } from "../src/lock.ts";
import { createApp } from "../src/panel/server.ts";

const broken = vi.hoisted(() => ({ on: false, code: "EIO" }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) => {
    if (broken.on && String(path).endsWith("run.lock"))
      throw Object.assign(new Error("EIO: i/o error, open 'run.lock'"), { code: broken.code });
    return (fs.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.readFileSync;
  return { ...fs, default: { ...fs, readFileSync }, readFileSync };
});

afterEach(() => {
  Object.assign(broken, { on: false, code: "EIO" });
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

const WAY_OUT =
  /^cannot read the run lock .+run\.lock \(EACCES\): give it to the user Loge runs as, or remove it while no/;

it("tells a lock file it cannot read from none", () => {
  const dir = mkdtempSync(join(tmpdir(), "loge-lock-eio-"));
  Object.assign(broken, { on: true, code: "ENOENT" });
  expect(lockProblem(dir)).toBeUndefined();
  broken.code = "EACCES";
  expect(lockProblem(dir)).toMatch(WAY_OUT);
  broken.on = false;
  const l = acquireRunLock(dir, "cli apply");
  expect(lockProblem(dir)).toBeUndefined();
  expect(lockHolder(dir)?.owner).toBe("cli apply");
  l.release();
});

it("is a failed check of the doctor, and the panel refuses a restart with the way out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loge-lock-eio-"));
  writeFileSync(join(dir, "run.lock"), "{}");
  const restarted: string[] = [];
  const docker = {
    apiVersion: async () => "1.47",
    info: async () => ({ ServerVersion: "28.3.1" }),
    listContainers: async () => [],
    inspect: async () => undefined,
    restart: async (id: string) => void restarted.push(id),
  } as unknown as Docker;
  const { app, auth } = await createApp(dir, docker);
  const H = { "Content-Type": "application/json", Host: "panel.test", Origin: "http://panel.test" };
  const cookieOf = (r: Response) =>
    r.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  const post = (path: string, body: unknown, more: Record<string, string> = {}) =>
    app.request(path, { method: "POST", headers: { ...H, ...more }, body: JSON.stringify(body) });
  const Cookie = cookieOf(await post("/api/setup/token", { token: auth.token() }));
  const admin = await post("/api/setup/admin", { user: "admin", password: "correct horse" }, { Cookie });
  const { apiToken } = (await admin.json()) as { apiToken: string };

  Object.assign(broken, { on: true, code: "EACCES" });
  const { checks } = await diagnose(dir, { docker });
  const lock = checks.filter((c) => c.name === "Run lock");
  expect(lock).toEqual([expect.objectContaining({ ok: false, area: "permissions" })]);
  expect(lock[0]?.detail).toMatch(WAY_OUT);

  const r = await post("/api/services/jellyfin/restart", {}, { Cookie: cookieOf(admin), "X-Loge-Token": apiToken });
  expect(r.status).toBe(409);
  expect(JSON.stringify(await r.json())).toContain("(EACCES): give it to the user Loge runs as");
  expect(restarted).toEqual([]);
});
