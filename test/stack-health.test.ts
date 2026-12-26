import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { loadConfig } from "../src/config.ts";
import { Secrets } from "../src/ctx.ts";
import type { ContainerSummary, Docker } from "../src/docker.ts";
import { createApp } from "../src/panel/server.ts";
import { stackHealth } from "../src/panel/stack.ts";
import { services } from "../src/plugins/index.ts";
import { Store } from "../src/secrets.ts";

process.env.NODE_ENV = "production";

const base = {
  version: 1,
  storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
  mode: "download",
  plugins: ["core", "downloads"],
};

function install(config: Record<string, unknown> = base) {
  const dir = mkdtempSync(join(tmpdir(), "loge-stack-"));
  writeFileSync(join(dir, "loge.yaml"), stringify(config));
  const store = new Store(dir);
  store.set("panel.setupDone", true);
  const cfg = loadConfig(join(dir, "loge.yaml"));
  const list: ContainerSummary[] = services(cfg, new Secrets(store, cfg)).map((s) => ({
    Id: s.id,
    Names: [`/loge-${s.id}`],
    Image: s.spec.image,
    State: "running",
    Status: "Up 3 days",
    Labels: { "loge.managed": "true", "loge.service": s.id },
  }));
  let asked = 0;
  const docker = {
    listContainers: async () => {
      asked++;
      return list;
    },
    inspect: async () => undefined,
  };
  const one = (id: string) => list.find((c) => c.Id === id) as ContainerSummary;
  return { dir, store, cfg, list, one, docker, asked: () => asked };
}
type Install = ReturnType<typeof install>;

async function ask(i: Install) {
  const { app } = await createApp(i.dir, i.docker as unknown as Docker);
  const get = () => app.request("/api/health/stack", { headers: { Host: "panel.test" } });
  const r = await get();
  return { status: r.status, body: await r.text(), r, get };
}
const health = (i: Install, more: Partial<Parameters<typeof stackHealth>[0]> = {}) =>
  stackHealth({
    dataDir: i.dir,
    store: i.store,
    docker: i.docker,
    desired: { current: () => i.cfg },
    busy: () => false,
    pending: () => false,
    keepMs: 0,
    ...more,
  });

const OK = '{"ok":true}';
const DOWN = '{"ok":false}';

describe("the status for an uptime monitor (#49)", () => {
  it("answers 200 without a session while everything runs, and says nothing else", async () => {
    const i = install();
    i.one("jellyfin").Status = "Up 10 seconds (health: starting)";
    const a = await ask(i);
    expect([a.status, a.body]).toEqual([200, OK]);
    expect(a.r.headers.getSetCookie()).toEqual([]);
    expect(a.r.headers.get("cache-control")).toBe("no-store");
  });

  it("answers 503 when a service is stopped, unhealthy, restarting or gone, with the same few words", async () => {
    for (const break_ of [
      (i: Install) => Object.assign(i.one("sonarr"), { State: "exited", Status: "Exited (1) 4 minutes ago" }),
      (i: Install) => Object.assign(i.one("jellyfin"), { Status: "Up 3 days (unhealthy)" }),
      (i: Install) => Object.assign(i.one("radarr"), { State: "restarting", Status: "Restarting (1)" }),
      (i: Install) => i.list.splice(i.list.indexOf(i.one("caddy")), 1),
    ]) {
      const i = install();
      break_(i);
      const a = await ask(i);
      expect([a.status, a.body]).toEqual([503, DOWN]);
    }
  });

  it("answers 503 for a job that failed, not for one that is no longer in use", async () => {
    const at = new Date().toISOString();
    const i = install();
    i.store.set("jobs", { "a-job-from-before": { at, status: "failed", detail: "x" } });
    expect((await ask(i)).status).toBe(200);
    i.store.set("jobs", { "download-health": { at, status: "failed", detail: "http://192.168.1.10 secret detail" } });
    const a = await ask(i);
    expect([a.status, a.body]).toEqual([503, DOWN]);
  });

  it("raises no alarm before setup is done, and one when loge.yaml or state.json is broken", async () => {
    const i = install();
    i.list.length = 0;
    i.store.set("panel.setupDone", undefined);
    expect((await ask(i)).status).toBe(200);
    i.store.set("panel.setupDone", true);
    const { get } = await ask(i);
    expect((await get()).status).toBe(503);
    const j = install();
    writeFileSync(join(j.dir, "loge.yaml"), "version: [");
    expect((await ask(j)).status).toBe(503);
    const k = install();
    const broken = health(k, {
      store: {
        get: () => {
          throw new Error("state.json");
        },
      },
    });
    expect(await broken()).toBe(false);
  });

  it("counts a container of the user's own that Loge uses", async () => {
    const i = install({ ...base, adopt: { jellyfin: { container: "media-server" } } });
    expect((await ask(i)).status).toBe(503);
    i.list.push({ Id: "x", Names: ["/media-server"], Image: "x", State: "running", Status: "Up", Labels: {} });
    expect((await ask(i)).status).toBe(200);
  });

  it("asks Docker once in 30 s, also for a crowd and when the answer is no", async () => {
    const i = install();
    i.one("sonarr").State = "exited";
    const { get } = await ask(i);
    const before = i.asked();
    const all = await Promise.all(Array.from({ length: 200 }, get));
    expect(all.every((r) => r.status === 503)).toBe(true);
    expect(i.asked()).toBe(before);
    expect(before).toBe(1);
  });

  it("does not wait for a Docker that hangs", async () => {
    const i = install();
    expect(await health(i, { docker: { listContainers: () => new Promise(() => {}) }, dockerMs: 20 })()).toBe(false);
    expect(await health(i, { docker: { listContainers: () => Promise.reject(new Error("socket")) } })()).toBe(false);
  });

  it("keeps its answer while Loge restarts containers itself, and notices what is wrong afterwards", async () => {
    const i = install();
    let busy = false;
    const h = health(i, { busy: () => busy });
    expect(await h()).toBe(true);
    busy = true;
    i.one("jellyfin").State = "exited";
    expect(await h()).toBe(true);
    busy = false;
    expect(await h()).toBe(false);
    busy = true;
    expect(await h()).toBe(false);
  });

  it("does not miss a service that no Apply has set up yet, and writes nothing", async () => {
    const i = install({ ...base, plugins: ["core", "downloads", "subtitles"] });
    i.list.splice(i.list.indexOf(i.one("bazarr")), 1);
    expect(await health(i)()).toBe(false);
    expect(await health(i, { pending: () => true })()).toBe(true);
    i.one("sonarr").State = "exited";
    expect(await health(i, { pending: () => true })()).toBe(false);

    const j = install();
    const empty = mkdtempSync(join(tmpdir(), "loge-stack-empty-"));
    mkdirSync(join(empty, "secrets"));
    await health(j, { dataDir: empty })();
    expect(readdirSync(join(empty, "secrets"))).toEqual([]);
    expect(readdirSync(empty)).toEqual(["secrets"]);
  });
});
