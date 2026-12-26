import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { versions } from "../src/catalog.ts";
import { parseConfig } from "../src/config.ts";
import { Docker } from "../src/docker.ts";
import { run } from "../src/engine.ts";
import { lockHolder } from "../src/lock.ts";
import { PROBE_MAX_MS } from "../src/storage.ts";
import { type Plan, readPlan, writePlan } from "../src/update.ts";

// NAS probe volumes the fake daemon holds (label loge.probe=true), and the ones a run removed
const probes = vi.hoisted(() => ({ list: [] as { Name: string; CreatedAt: string }[], removed: [] as string[] }));
// a run lock another process takes over at the first network call (or the first container start), and the Docker
// calls the fake saw
const fake = vi.hoisted(() => ({
  takeoverIn: undefined as string | undefined,
  takeoverAt: "ensureNetwork" as "ensureNetwork" | "start",
  calls: [] as string[],
}));
const takeover = vi.hoisted(() => async (at: string) => {
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  if (!fake.takeoverIn || fake.takeoverAt !== at) return;
  const now = new Date().toISOString();
  const other = { owner: "cli apply", host: "elsewhere", pid: 1, since: now, beat: now, token: "theirs" };
  writeFileSync(join(fake.takeoverIn, "run.lock"), JSON.stringify(other));
  fake.takeoverIn = undefined;
});

vi.mock("../src/docker.ts", async (original) => ({
  ...(await original<typeof import("../src/docker.ts")>()),
  Docker: class {
    async ping() {}
    async info() {
      return { ServerVersion: "29.0.0" };
    }
    async ensureNetwork() {
      fake.calls.push("ensureNetwork");
      await takeover("ensureNetwork");
    }
    async ensureVolume() {}
    async create(spec: { name: string }) {
      fake.calls.push(`create ${spec.name}`);
      return `id-${spec.name}`;
    }
    async start(id: string) {
      fake.calls.push(`start ${id}`);
      await takeover("start");
    }
    async putArchive() {}
    async listContainers() {
      fake.calls.push("listContainers");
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
    // an image Loge pulled earlier: this fake cannot list images, so an attempt to clean up would say so in the log
    mkdirSync(join(dir, "update"));
    writeFileSync(join(dir, "update/images.json"), JSON.stringify({ "example/app:1": "sha256:1" }));
    const lines: string[] = [];
    const pending = run(dir, cfg, (m) => lines.push(m));
    await vi.advanceTimersByTimeAsync(32000);
    const result = await pending;
    expect(lines.join("\n")).not.toContain("old image"); // not after a failed run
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
      status: "ok",
      detail: "removed 1 leftover NAS probe volume",
    });
  } finally {
    probes.list = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("stops a run whose lock another process took over, with a failed loge / lock step", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loge-engine-"));
  vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
  fake.takeoverIn = dir;
  fake.calls = [];
  try {
    const cfg = parseConfig({
      version: 1,
      storage: { media: "/srv/media", downloads: "/srv/media/dl" },
      adopt: { jellyfin: { container: "box" } },
    });
    const result = await run(dir, cfg, () => {});
    expect(result.results).toContainEqual({
      service: "loge",
      step: "lock",
      status: "failed",
      detail: "another run took over the run lock (cli apply on elsewhere); this run stopped",
    });
    // the adopted service's health and the wiring never ran, and no container was touched after the takeover
    expect(result.results.some((r) => r.step === "health")).toBe(false);
    expect(fake.calls.slice(fake.calls.indexOf("ensureNetwork") + 1)).toEqual(["listContainers"]);
    expect(lockHolder(dir)?.owner).toBe("cli apply"); // left to the run that took it over
  } finally {
    fake.takeoverIn = undefined;
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps in its result what a run did before its lock was taken over, and leaves the update plan alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loge-engine-"));
  vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
  // an update whose Apply failed after the swap: a finished run would write its result into this plan
  const plan = { kind: "update", from: "0.0.1", to: versions.loge, status: "failed", swapped: true, log: [] };
  writePlan(dir, { ...plan, fromImage: "a", toImage: "b", container: "loge", backup: "b1", at: "t" } as Plan);
  fake.takeoverIn = dir;
  fake.takeoverAt = "start";
  fake.calls = [];
  try {
    const cfg = parseConfig({ version: 1, storage: { media: "/srv/media", downloads: "/srv/media/dl" } });
    const result = await run(dir, cfg, () => {});
    const created = fake.calls.filter((c) => c.startsWith("create "));
    expect(created).toHaveLength(1); // the takeover came at the first start: no second container
    expect(result.results).toContainEqual({
      service: created[0]?.slice("create loge-".length),
      step: "container",
      status: "done",
      detail: "created",
    });
    expect(result.results.at(-1)).toMatchObject({ service: "loge", step: "lock", status: "failed" });
    expect(result.changed).toBe(1);
    expect(readPlan(dir)).toMatchObject({ status: "failed" });
    expect(readPlan(dir)?.result).toBeUndefined();
  } finally {
    fake.takeoverIn = undefined;
    fake.takeoverAt = "ensureNetwork";
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("names host names from an older loge.yaml that cannot be used, and goes on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loge-engine-"));
  // the storage test fails, so the run ends before it would start services
  const storage = vi.spyOn(Docker.prototype, "runOnce").mockResolvedValue({ code: 1, output: "" });
  try {
    const cfg = parseConfig({
      version: 1,
      storage: { media: "/srv/media", downloads: "/srv/media/dl" },
      access: { mode: "domain", domain: "example.org", hosts: { jellyfin: "tv", panel: "tv" } },
    });
    const { results } = await run(dir, cfg, () => {});
    expect(results).toContainEqual({
      service: "loge",
      step: "host names",
      status: "ok",
      detail: expect.stringMatching(
        /^warning: access\.hosts: jellyfin and panel both use "tv"; each needs its own name/,
      ),
    });
    expect(results).toContainEqual(expect.objectContaining({ service: "storage", status: "failed" }));
  } finally {
    storage.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
