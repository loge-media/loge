// The Services page lists the jobs that can run: with the user's own Sonarr and Radarr, the jobs that are not Loge's
// business there are neither listed nor offered as "Run now".
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import type { Docker } from "../src/docker.ts";
import { createApp } from "../src/panel/server.ts";

process.env.NODE_ENV = "production";
const dir = mkdtempSync(join(tmpdir(), "loge-jobs-adopted-"));
const fakeDocker = { listContainers: async () => [], inspect: async () => undefined } as unknown as Docker;
const H = { "Content-Type": "application/json", Host: "panel.test", Origin: "http://panel.test" };
let me: Record<string, string>;
let app: Awaited<ReturnType<typeof createApp>>["app"];
const req = (method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: me, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const listed = async () => ((await (await req("GET", "/api/jobs")).json()) as { id: string }[]).map((j) => j.id);

beforeAll(async () => {
  const made = await createApp(dir, fakeDocker);
  app = made.app;
  const post = (path: string, body: unknown, cookie = "") =>
    app.request(path, { method: "POST", headers: { ...H, Cookie: cookie }, body: JSON.stringify(body) });
  const cookieOf = (r: Response) =>
    r.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  const setup = cookieOf(await post("/api/setup/token", { token: made.auth.token() }));
  const admin = await post("/api/setup/admin", { user: "admin", password: "correct horse" }, setup);
  const { apiToken } = (await admin.json()) as { apiToken: string };
  me = { ...H, Cookie: cookieOf(admin), "X-Loge-Token": apiToken };
  await req("PUT", "/api/config", {
    storage: { media: "/srv/m", downloads: "/srv/m/dl" },
    content: ["movies", "series"],
    mode: "download",
    plugins: ["core", "downloads"],
  });
});

it("lists Loge's jobs for its own Sonarr and Radarr", async () => {
  expect(await listed()).toEqual(expect.arrayContaining(["first-imports", "download-health"]));
});

it("lists only jobs that can run once the user's own Sonarr and Radarr are used", async () => {
  const saved = await req("PUT", "/api/config", {
    adopt: {
      jellyfin: { container: "jf", connect: true },
      sonarr: { container: "tv", connect: true },
      radarr: { container: "films", connect: true },
    },
  });
  expect(saved.status).toBe(200);
  const ids = await listed();
  expect(ids).not.toContain("first-imports");
  expect(ids).not.toContain("download-health");
  // every job on the list can be started: none answers "no such job"
  for (const id of ids) expect((await req("POST", `/api/jobs/${id}/run`)).status, id).not.toBe(404);
});
