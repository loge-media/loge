import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import { run } from "../src/engine.ts";
import { lockHolder } from "../src/lock.ts";
import { PROBE_MAX_MS } from "../src/storage.ts";

// NAS probe volumes the fake daemon holds (label loge.probe=true), and the ones a run removed
const probes = vi.hoisted(() => ({ list: [] as { Name: string; CreatedAt: string }[], removed: [] as string[] }));

vi.mock("../src/docker.ts", async (original) => ({
  ...(await original<typeof import("../src/docker.ts")>()),
  Docker: class {
    async ping() {}
    async info() {
      return { ServerVersion: "29.0.0" };
    }
    async ensureNetwork() {}
    async listContainers() {
      return [];
    }
    async listVolumes(label?: string) {
      return label === "loge.probe=true" ? probes.list.map((v) => ({ ...v, Labels: {} })) : [];
    }
    async removeVolume(name: string) {
      probes.removed.push(name);
      return true;
    }
    async hasImage() {
      return true;
    }
    async runOnce() {
      return { code: 0, output: "" };
    }
    async call() {
      return { NetworkSettings: { Networks: { loge: {} } } };
    }
  },
}));
vi.mock("../src/adopt.ts", async (original) => ({
  ...(await original<typeof import("../src/adopt.ts")>()),
  resolveAdopted: async () => ({
    results: [{ service: "jellyfin", step: "adopt", status: "ok" }],
    endpoints: [{ service: "jellyfin", container: "box", hostUrl: "http://box", host: "box", port: 8096, urlBase: "" }],
  }),
}));

it("counts an adopted service that fails health after discovery as a failed run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loge-engine-"));
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
  try {
    const cfg = parseConfig({
      version: 1,
      storage: { media: "/srv/media", downloads: "/srv/media/dl" },
      adopt: { jellyfin: { container: "box" } },
      timezone: "Europe/Zurch",
    });
    const pending = run(dir, cfg, () => {});
    await vi.advanceTimersByTimeAsync(32000);
    const result = await pending;
    expect(result.results).toContainEqual(
      expect.objectContaining({ service: "jellyfin", step: "health", status: "failed" }),
    );
    expect(result.results).toContainEqual(
      expect.objectContaining({ service: "jellyfin", step: "libraries", status: "skipped" }),
    );
    // an unknown time zone from an older loge.yaml is a warning: it neither stops the run nor counts as failed
    expect(result.results).toContainEqual({
      service: "loge",
      step: "timezone",
      status: "ok",
      detail: expect.stringMatching(/^warning: timezone in loge\.yaml: "Europe\/Zurch" is not a time zone/),
    });
    expect(result.failed).toBe(1);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("hands the result to `record` while the run lock is still held, and lets go of the lock afterwards", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loge-engine-"));
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
  try {
    const cfg = parseConfig({
      version: 1,
      storage: { media: "/srv/media", downloads: "/srv/media/dl" },
      adopt: { jellyfin: { container: "box" } },
    });
    const seen: { owner?: string; failed: number }[] = [];
    const pending = run(dir, cfg, () => {}, false, {
      owner: "cli apply",
      record: (res) => seen.push({ owner: lockHolder(dir)?.owner, failed: res.failed }),
    });
    await vi.advanceTimersByTimeAsync(32000);
    const result = await pending;
    // `loge apply` saves its result here (src/main.ts): an update that takes the lock next finds the write done
    expect(seen).toEqual([{ owner: "cli apply", failed: result.failed }]);
    expect(lockHolder(dir)).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("removes NAS probe volumes an interrupted probe left behind at the start of a run, not a young one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loge-engine-"));
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
  const now = Date.now();
  probes.list = [
    { Name: "loge-probe-old", CreatedAt: new Date(now - PROBE_MAX_MS - 1000).toISOString() },
    { Name: "loge-probe-young", CreatedAt: new Date(now - 5000).toISOString() },
  ];
  probes.removed = [];
  try {
    const cfg = parseConfig({
      version: 1,
      storage: { media: "/srv/media", downloads: "/srv/media/dl" },
      adopt: { jellyfin: { container: "box" } },
    });
    const pending = run(dir, cfg, () => {});
    await vi.advanceTimersByTimeAsync(32000);
    const result = await pending;
    expect(probes.removed).toEqual(["loge-probe-old"]);
    expect(result.results).toContainEqual({
      service: "loge",
      step: "cleanup",
      status: "done",
      detail: "removed 1 leftover NAS probe volume",
    });
  } finally {
    probes.list = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});
