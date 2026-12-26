// The panel's own host port (#42), and the list of published sites on the Access page (#44).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Docker } from "../src/docker.ts";
import { panelPortOf } from "../src/panel/port.ts";
import { createApp } from "../src/panel/server.ts";
import { Store } from "../src/secrets.ts";

type Binding = { HostIp?: string; HostPort?: string };
const container = (ports?: Binding[] | null, asked?: Binding[]) => ({
  NetworkSettings: { Ports: { "8080/tcp": ports } },
  HostConfig: { PortBindings: { "8080/tcp": asked } },
});

/** A Docker whose inspect gives these answers in turn (the last one from then on), and a clock. */
function lookup(...answers: unknown[]) {
  const seen = { asked: 0, now: 0 };
  const inspect = async () => {
    const a = answers[Math.min(seen.asked++, answers.length - 1)];
    if (a instanceof Error) throw a;
    return a;
  };
  const port = panelPortOf({ inspect } as unknown as Docker, { contained: () => true, now: () => seen.now });
  return { seen, port };
}

describe("the panel's host port", () => {
  it("asks Docker again after a failed lookup, and keeps the answer once it has one", async () => {
    const { seen, port } = lookup(new Error("socket hang up"), container([{ HostPort: "8090" }]));
    expect(await port()).toBe(8080);
    // a slow Docker is not asked with every request
    expect(await port()).toBe(8080);
    expect(seen.asked).toBe(1);
    seen.now += 5000;
    expect(await Promise.all([port(), port()])).toEqual([8090, 8090]);
    seen.now += 3600_000;
    expect(await port()).toBe(8090);
    expect(seen.asked).toBe(2);
  });

  it("asks again when Docker does not find the container", async () => {
    const { seen, port } = lookup(undefined, container([{ HostPort: "8090" }]));
    expect(await port()).toBe(8080);
    seen.now += 5000;
    expect(await port()).toBe(8090);
  });

  it.each([
    ["the port Docker chose", container([{ HostIp: "0.0.0.0", HostPort: "49153" }], [{ HostPort: "" }]), 49153],
    ["the first binding with a port", container([{ HostPort: "" }, { HostIp: "::", HostPort: "9000" }]), 9000],
    ["the port asked for, when none is listed", container(null, [{ HostPort: "9000" }]), 9000],
    ["the container's own port, when it is not published", container(null), 8080],
  ])("reads %s", async (_what, me, want) => {
    const { seen, port } = lookup(me);
    expect(await port()).toBe(want);
    await port();
    expect(seen.asked).toBe(1);
  });

  it("does not ask Docker outside a container", async () => {
    const inspect = async () => Promise.reject(new Error("asked"));
    expect(await panelPortOf({ inspect } as unknown as Docker, { contained: () => false })()).toBe(8080);
  });
});

describe("GET /api/access/targets", () => {
  const dir = mkdtempSync(join(tmpdir(), "loge-targets-"));
  const H = { "Content-Type": "application/json", Host: "panel.test", Origin: "http://panel.test" };
  let app: Awaited<ReturnType<typeof createApp>>["app"];
  let me: Record<string, string>;
  const cookieOf = (r: Response) =>
    r.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");

  beforeAll(async () => {
    const docker = {
      listContainers: async () => [],
      inspect: async () => container([{ HostPort: "9000" }]),
    } as unknown as Docker;
    const made = await createApp(dir, docker, { panelPort: panelPortOf(docker, { contained: () => true }) });
    app = made.app;
    const post = (path: string, body: unknown, cookie = "") =>
      app.request(path, { method: "POST", headers: { ...H, Cookie: cookie }, body: JSON.stringify(body) });
    const setup = cookieOf(await post("/api/setup/token", { token: made.auth.token() }));
    const admin = await post("/api/setup/admin", { user: "admin", password: "correct horse" }, setup);
    const { apiToken } = (await admin.json()) as { apiToken: string };
    me = { ...H, Cookie: cookieOf(admin), "X-Loge-Token": apiToken };
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const targets = () => app.request("/api/access/targets", { headers: me });
  const save = async (sections: object) => {
    const r = await app.request("/api/config", { method: "PUT", headers: me, body: JSON.stringify(sections) });
    expect(await r.json()).toEqual({ valid: true });
  };
  const listed = async () =>
    ((await (await targets()).json()) as { key: string; port: number | null }[]).map((t) => [t.key, t.port]);

  it("needs a session and a saved configuration", async () => {
    expect((await app.request("/api/access/targets", { headers: H })).status).toBe(401);
    expect((await targets()).status).toBe(409);
  });

  it("lists what the plugins publish, in every access mode, and the panel with its real port", async () => {
    await save({ storage: { media: "/srv/m", downloads: "/srv/m/dl" }, plugins: ["core", "downloads"] });
    expect(await listed()).toEqual([
      ["jellyfin", 8096],
      ["panel", 9000],
    ]);
    await save({ plugins: ["core", "downloads", "requests", "audiobooks"] });
    const all = [
      ["audiobooks", 13378],
      ["jellyfin", 8096],
      ["panel", 9000],
      ["seerr", 5055],
    ];
    expect((await listed()).sort()).toEqual(all);
    // with a proxy of the user's own the services publish their ports themselves
    await save({ access: { mode: "proxy" } });
    expect((await listed()).sort()).toEqual(all);
    expect(await (await targets()).json()).toContainEqual({
      key: "audiobooks",
      title: "Audiobookshelf",
      port: 13378,
      host: "books",
    });
  });

  it("gives an adopted Jellyfin the port Apply found, and none before that or for another container", async () => {
    await save({ plugins: ["core"], adopt: { jellyfin: { container: "my-jellyfin", connect: true } } });
    const jellyfin = async () => (await listed()).find(([k]) => k === "jellyfin")?.[1];
    expect(await jellyfin()).toBeNull();
    const store = new Store(dir);
    store.set("adopt.resolved", { jellyfin: { service: "jellyfin", name: "my-jellyfin", lanPort: 18096 } });
    expect(await jellyfin()).toBe(18096);
    store.set("adopt.resolved", { jellyfin: { service: "jellyfin", name: "an-older-one", lanPort: 18097 } });
    expect(await jellyfin()).toBeNull();
  });
});
