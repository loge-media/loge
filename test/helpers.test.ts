import { describe, expect, it } from "vitest";
import type { ContainerSummary, Docker } from "../src/docker.ts";
import { cleanupHelpers, helperLabels } from "../src/helpers.ts";

const NOW = Date.parse("2026-11-12T06:00:00Z");
const MIN = 60_000;

function box(name: string, state: string, agoMs: number, labels: Record<string, string> = { "loge.helper": "true" }) {
  return {
    Id: `id-${name}`,
    Names: [`/${name}`],
    Image: "busybox",
    State: state,
    Labels: labels,
    Created: Math.floor((NOW - agoMs) / 1000),
  } satisfies ContainerSummary;
}

function fake(list: ContainerSummary[], failRemove = false) {
  const removed: string[] = [];
  const asked: (string | undefined)[] = [];
  const docker = {
    listContainers: async (label?: string) => {
      asked.push(label);
      // the daemon filters by label; mimic it
      return list.filter((c) => c.Labels["loge.helper"] === "true");
    },
    remove: async (id: string) => {
      if (failRemove) throw new Error("daemon says no");
      removed.push(id);
    },
  } as unknown as Pick<Docker, "listContainers" | "remove">;
  return { docker, removed, asked };
}

describe("helper cleanup", () => {
  it("removes stopped helpers, but not ones that may still be in use", async () => {
    const { docker, removed, asked } = fake([
      box("loge-helper-old", "exited", 30 * MIN),
      box("loge-helper-made", "created", 30 * MIN),
      box("loge-helper-fresh", "exited", 30 * 1000),
    ]);
    expect(await cleanupHelpers(docker, () => {}, NOW)).toBe(2);
    expect(asked).toEqual(["loge.helper=true"]);
    expect(removed.sort()).toEqual(["id-loge-helper-made", "id-loge-helper-old"]);
  });

  it("removes running helpers only after their own timeout", async () => {
    const { docker, removed } = fake([
      box("loge-helper-a", "running", 1 * MIN, helperLabels(120_000, NOW - 1 * MIN)),
      box("loge-helper-b", "running", 20 * MIN, helperLabels(120_000, NOW - 20 * MIN)),
      // a volume backup may run for an hour
      box("loge-helper-c", "running", 20 * MIN, helperLabels(3600_000, NOW - 20 * MIN)),
      box("loge-portcheck", "running", 10 * MIN, helperLabels(5 * MIN, NOW - 10 * MIN)),
    ]);
    expect(await cleanupHelpers(docker, () => {}, NOW)).toBe(2);
    expect(removed.sort()).toEqual(["id-loge-helper-b", "id-loge-portcheck"]);
  });

  it("falls back to the age for helpers of an older Loge (no until label)", async () => {
    const { docker, removed } = fake([
      box("loge-helper-young", "running", 20 * MIN),
      box("loge-helper-ancient", "running", 2 * 60 * MIN),
      box("someone-else", "running", 2 * 60 * MIN),
    ]);
    await cleanupHelpers(docker, () => {}, NOW);
    expect(removed).toEqual(["id-loge-helper-ancient"]);
  });

  it("never touches a running updater or containers without the label", async () => {
    const { docker, removed } = fake([
      box("loge-updater", "running", 5 * 60 * MIN, helperLabels(MIN, NOW - 5 * 60 * MIN)),
      box("jellyfin", "exited", 60 * MIN, { "loge.managed": "true" }),
    ]);
    expect(await cleanupHelpers(docker, () => {}, NOW)).toBe(0);
    expect(removed).toEqual([]);
  });

  it("logs a failing remove instead of throwing", async () => {
    const lines: string[] = [];
    const { docker } = fake([box("loge-helper-x", "exited", 30 * MIN)], true);
    await expect(cleanupHelpers(docker, (m) => lines.push(m), NOW)).resolves.toBe(0);
    expect(lines).toEqual(["helper cleanup: loge-helper-x: daemon says no"]);
    const broken = { listContainers: () => Promise.reject(new Error("no socket")) } as unknown as Docker;
    await expect(cleanupHelpers(broken, () => {}, NOW)).resolves.toBe(0);
  });
});
