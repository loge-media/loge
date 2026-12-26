// The panel's API for a Loge that Compose made: it says so, and starts no update.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import type { Docker } from "../src/docker.ts";
import { buildApi } from "../src/panel/api.ts";
import type { PanelAuth } from "../src/panel/auth.ts";
import { Runner } from "../src/panel/runner.ts";
import { Store } from "../src/secrets.ts";

const compose = { project: "media", service: "loge", files: "/srv/stacks/media/compose.yml", swapped: false };
vi.mock("../src/releases.ts", async (original) => ({
  ...(await original<typeof import("../src/releases.ts")>()),
  self: async () => ({ name: "loge", image: "r/loge:1.0.0", imageId: "sha256:me", dataSource: "loge-data", compose }),
}));

const dir = mkdtempSync(join(tmpdir(), "loge-compose-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("tells the page about Compose and refuses to start an update", async () => {
  const store = new Store(dir);
  store.set("update.check", { at: "x", latest: { version: "99.0.0", image: "r/loge:99.0.0", changes: [] } });
  // no Docker call is expected: any would throw
  const api = buildApi({
    dataDir: dir,
    store,
    docker: {} as Docker,
    auth: { apiUser: async () => "admin" } as unknown as PanelAuth,
    clientIp: async () => "x",
    runner: new Runner(store),
  });
  const headers = { "Content-Type": "application/json", Host: "panel.test", Origin: "http://panel.test" };
  expect(await (await api.request("/update", { headers })).json()).toMatchObject({ inContainer: true, compose });
  const body = JSON.stringify({ version: "99.0.0" });
  const r = await api.request("/update/start", { method: "POST", headers, body });
  expect(r.status).toBe(409);
  expect(await r.text()).toMatch(/runs under Compose.*r\/loge:99\.0\.0/);
});
