// While Loge swaps to another release the panel starts nothing else (#48), and restarts no service (#22).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { Docker } from "../src/docker.ts";
import { acquireRunLock } from "../src/lock.ts";
import { createApp } from "../src/panel/server.ts";

process.env.NODE_ENV = "production";
let busy = true;
vi.mock("../src/update.ts", async (original) => ({
  ...(await original<typeof import("../src/update.ts")>()),
  swapping: () => busy,
}));

it("answers 409 to a job and to Apply during an update", async () => {
  const docker = { listContainers: async () => [], inspect: async () => undefined } as unknown as Docker;
  const { app, auth } = await createApp(mkdtempSync(join(tmpdir(), "loge-panel-update-")), docker);
  const H = { "Content-Type": "application/json", Host: "panel.test", Origin: "http://panel.test" };
  const cookieOf = (r: Response) =>
    r.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  const send = (path: string, body: unknown, headers: Record<string, string>, method = "POST") =>
    app.request(path, { method, headers: { ...H, ...headers }, body: JSON.stringify(body) });
  const setup = cookieOf(await send("/api/setup/token", { token: auth.token() }, {}));
  const admin = await send("/api/setup/admin", { user: "admin", password: "correct horse" }, { Cookie: setup });
  const me = {
    Cookie: cookieOf(admin),
    "X-Loge-Token": ((await admin.json()) as { apiToken: string }).apiToken,
  };
  busy = false;
  await send("/api/config", { storage: { media: "/srv/m", downloads: "/srv/m/dl" } }, me, "PUT");
  expect((await send("/api/jobs/none/run", {}, me)).status).toBe(404);
  busy = true;
  for (const path of ["/api/jobs/none/run", "/api/apply"]) {
    const r = await send(path, {}, me);
    expect(r.status, path).toBe(409);
    expect(await r.json(), path).toEqual({ error: "an update is in progress" });
  }
});

it("refuses a service restart during a panel run, an update and while another process holds the run lock", async () => {
  const restarted: string[] = [];
  const docker = {
    listContainers: async () => [
      { Id: "id-prowlarr", Names: ["/loge-prowlarr"], Labels: { "loge.service": "prowlarr" } },
    ],
    inspect: async () => undefined,
    restart: async (id: string) => {
      restarted.push(id);
    },
  } as unknown as Docker;
  const dir = mkdtempSync(join(tmpdir(), "loge-panel-restart-"));
  const { app, auth, runner } = await createApp(dir, docker);
  const H = { "Content-Type": "application/json", Host: "panel.test", Origin: "http://panel.test" };
  const cookieOf = (r: Response) =>
    r.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  const send = (path: string, body: unknown, headers: Record<string, string>) =>
    app.request(path, { method: "POST", headers: { ...H, ...headers }, body: JSON.stringify(body) });
  const setup = cookieOf(await send("/api/setup/token", { token: auth.token() }, {}));
  const admin = await send("/api/setup/admin", { user: "admin", password: "correct horse" }, { Cookie: setup });
  const me = {
    Cookie: cookieOf(admin),
    "X-Loge-Token": ((await admin.json()) as { apiToken: string }).apiToken,
  };
  const restart = () => send("/api/services/prowlarr/restart", {}, me);

  runner.kind = "apply"; // a panel run is going
  const running = await restart();
  expect(running.status).toBe(409);
  expect(await running.json()).toEqual({ error: "a apply run is in progress" });
  runner.kind = undefined;

  busy = true;
  const during = await restart();
  expect(during.status).toBe(409);
  expect(await during.json()).toEqual({ error: "an update is in progress" });

  busy = false;
  const lock = acquireRunLock(dir, "cli apply");
  try {
    const locked = await restart();
    expect(locked.status).toBe(409);
    expect(((await locked.json()) as { error: string }).error).toContain("cli apply");
  } finally {
    lock.release();
  }
  expect(restarted).toEqual([]);

  const free = await restart();
  expect(free.status).toBe(200);
  expect(restarted).toEqual(["id-prowlarr"]);
});
