// The panel's "Download backup": `loge export` behind the password, as a download that leaves nothing on the host.
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { readBundle } from "../src/backup.ts";
import type { Docker } from "../src/docker.ts";
import { acquireRunLock } from "../src/lock.ts";
import { createApp } from "../src/panel/server.ts";

process.env.NODE_ENV = "production";

const dir = mkdtempSync(join(tmpdir(), "loge-panel-backup-"));
const fakeDocker = { listContainers: async () => [], inspect: async () => undefined } as unknown as Docker;
const H = { "Content-Type": "application/json", Host: "panel.test", Origin: "http://panel.test" };
let app: Awaited<ReturnType<typeof createApp>>["app"];
let me: Record<string, string>;

const cookieOf = (r: Response) =>
  r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
const backup = (password: string, headers = me) =>
  app.request("/api/backup", { method: "POST", headers, body: JSON.stringify({ password }) });
const leftovers = () => readdirSync(tmpdir()).filter((n) => n.startsWith("loge-backup-"));

beforeAll(async () => {
  const made = await createApp(dir, fakeDocker);
  app = made.app;
  const post = (path: string, body: unknown, cookie = "") =>
    app.request(path, { method: "POST", headers: { ...H, Cookie: cookie }, body: JSON.stringify(body) });
  const setup = cookieOf(await post("/api/setup/token", { token: made.auth.token() }));
  const admin = await post("/api/setup/admin", { user: "admin", password: "correct horse" }, setup);
  const { apiToken } = (await admin.json()) as { apiToken: string };
  me = { ...H, Cookie: cookieOf(admin), "X-Loge-Token": apiToken };
  const put = await app.request("/api/config", {
    method: "PUT",
    headers: me,
    body: JSON.stringify({ storage: { media: "/srv/m", downloads: "/srv/m/dl" } }),
  });
  expect(await put.json()).toEqual({ valid: true });
});

describe("panel backup", () => {
  it("needs a session and the password again", async () => {
    expect((await backup("correct horse", H)).status).toBe(401);
    const wrong = await backup("not my password");
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toEqual({ error: "wrong password" });
  });

  it("answers the export as a download and leaves no file behind", async () => {
    const before = leftovers();
    const r = await backup("correct horse");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/gzip");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("content-disposition")).toMatch(/^attachment; filename="loge-.+-\d{8}-\d{4}\.json\.gz"$/);
    expect(JSON.parse(decodeURIComponent(r.headers.get("x-loge-backup-notes") ?? ""))).toEqual({
      outside: [],
      skipped: [],
    });
    const file = join(mkdtempSync(join(tmpdir(), "loge-download-")), "b.json.gz");
    writeFileSync(file, Buffer.from(await r.arrayBuffer()));
    const { files } = readBundle(file);
    expect(files.get("loge.yaml")?.toString()).toContain("/srv/m");
    expect(files.has("panel.db")).toBe(true);
    expect(existsSync(join(dir, "backup"))).toBe(false);
    expect(leftovers()).toEqual(before);
  });

  it("refuses while a run holds the lock", async () => {
    const lock = acquireRunLock(dir, "cli apply");
    try {
      const r = await backup("correct horse");
      expect(r.status).toBe(409);
      expect(((await r.json()) as { error: string }).error).toContain("cli apply");
    } finally {
      lock.release();
    }
  });
});
