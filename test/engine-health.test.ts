import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import { run } from "../src/engine.ts";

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
    async listVolumes() {
      return [];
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
