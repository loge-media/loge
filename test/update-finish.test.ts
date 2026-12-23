// The Apply after a swap: failed steps are tried again and never reported as done; no Apply during a swap.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { versions } from "../src/catalog.ts";
import type { Docker } from "../src/docker.ts";
import type { run as Run } from "../src/engine.ts";
import { lockHolder } from "../src/lock.ts";
import { Runner } from "../src/panel/runner.ts";
import { finishUpdate } from "../src/panel/server.ts";
import { Store } from "../src/secrets.ts";
import { type Plan, readPlan, writePlan } from "../src/update.ts";

let outcomes: number[] = [];
vi.mock("../src/engine.ts", async (original) => ({
  ...(await original<typeof import("../src/engine.ts")>()),
  run: async () => ({ results: [], failed: outcomes.shift() ?? 0, changed: 1, seconds: 0 }),
}));
const { run: realRun } = await vi.importActual<{ run: typeof Run }>("../src/engine.ts");

const setup = (over: Partial<Plan> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "loge-finish-"));
  writeFileSync(
    join(dir, "loge.yaml"),
    "version: 1\nadmin: { user: admin, passwordFile: /data/secrets/admin.pass }\nstorage: { media: /srv/m, downloads: /srv/m/dl }\n",
  );
  writePlan(dir, {
    kind: "rollback",
    from: "0.0.1",
    to: versions.loge,
    fromImage: "a",
    toImage: "b",
    container: "loge",
    backup: "b1",
    status: "applying",
    log: [],
    at: "t",
    ...over,
  });
  return dir;
};
const finish = async (failed: number[]) => {
  outcomes = failed;
  const dir = setup();
  const runner = new Runner(new Store(dir));
  await finishUpdate(dir, {} as Docker, runner, 1);
  await vi.waitFor(() => expect(readPlan(dir)?.status).not.toBe("applying"));
  await vi.waitFor(() => expect(runner.running).toBeFalsy());
  return readPlan(dir);
};

it("is done when a second try brings the late steps", async () => {
  expect(await finish([13, 0])).toMatchObject({ status: "done", result: { changed: 2, failed: 0 } });
});

it("is not done while steps fail, and says how many", async () => {
  const plan = await finish([3, 2, 2]);
  expect(plan).toMatchObject({ status: "failed", swapped: true, result: { failed: 2 } });
  expect(plan?.detail).toContain("2 steps failed");
  expect(outcomes).toEqual([]);
});

it("an Apply of any process that gets the lock during a swap changes nothing", async () => {
  const dir = setup({ status: "swapping" });
  await expect(realRun(dir, {} as never, () => {})).rejects.toThrow("in progress");
  expect(lockHolder(dir)).toBeUndefined();
});
