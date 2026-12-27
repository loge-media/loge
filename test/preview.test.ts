// `loge apply --dry-run` (#6), against a Docker daemon on a socket of its own that notes every request.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { containerSpec, type Service, specHash, versions } from "../src/catalog.ts";
import { loadConfig } from "../src/config.ts";
import { Secrets } from "../src/ctx.ts";
import { type ContainerSummary, Docker } from "../src/docker.ts";
import { recordRelease } from "../src/installed.ts";
import { services } from "../src/plugins/index.ts";
import { formatPreview, type Preview, preview } from "../src/preview.ts";
import { Store } from "../src/secrets.ts";

let dir: string;
let data: string;
let socket: string;
let server: Server;
let requests: string[];
let containers: ContainerSummary[];
let missingImages: string[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "loge-preview-"));
  data = join(dir, "data");
  mkdirSync(data);
  socket = join(dir, "docker.sock");
  [requests, containers, missingImages] = [[], [], []];
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://docker");
    const path = url.pathname.replace(/^\/v[\d.]+(?=\/)/, "");
    requests.push(`${req.method} ${path}`);
    const answer = (status: number, body: unknown) => res.writeHead(status).end(JSON.stringify(body));
    if (req.method !== "GET") return answer(500, { message: "a preview must not write" });
    if (path === "/version") return answer(200, { ApiVersion: "1.47", MinAPIVersion: "1.24" });
    if (path === "/_ping") return res.end("OK");
    if (path === "/info") return answer(200, { ServerVersion: "29.0.0" });
    if (path === "/containers/json") return answer(200, containers);
    if (path === "/volumes") return answer(200, { Volumes: [] });
    const image = path.match(/^\/images\/(.+)\/json$/)?.[1];
    if (image) return answer(missingImages.includes(decodeURIComponent(image)) ? 404 : 200, {});
    return answer(404, { message: `no ${path}` });
  });
  await new Promise<void>((r) => server.listen(socket, r));
});
afterEach(async () => {
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

const yaml = (over: object = {}) =>
  writeFileSync(
    join(data, "loge.yaml"),
    stringify({
      version: 1,
      storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
      mode: "hybrid",
      plugins: ["core", "downloads", "streaming"],
      ...over,
    }),
  );
const config = () => loadConfig(join(data, "loge.yaml"));
/** The containers an Apply of loge.yaml leaves behind; it also makes the secrets, as Apply does. */
function applied(): ContainerSummary[] {
  const store = new Store(data);
  recordRelease(store);
  return services(config(), new Secrets(store, config())).map((svc: Service) => {
    const spec = containerSpec(svc, specHash(svc));
    return {
      Id: `id-${svc.id}`,
      Names: [`/${spec.name}`],
      Image: spec.image,
      State: "running",
      Labels: spec.labels,
    };
  });
}
const box = (id: string) => containers.find((c) => c.Id === `id-${id}`) as ContainerSummary;
const lines = (p: Preview) => Object.fromEntries(p.containers.map((c) => [c.service, [c.change, c.detail]]));
const look = () => preview(data, config(), new Docker(socket));

/** Every file below `d` with its content and time: equal before and after means nothing was written. */
const snapshot = (d: string): unknown =>
  readdirSync(d, { recursive: true, encoding: "utf8" })
    .sort()
    .map((f) => {
      const s = statSync(join(d, f));
      return [f, s.mode, s.mtimeMs, s.isFile() ? readFileSync(join(d, f), "utf8") : ""];
    });

const dryRun = (...args: string[]) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const main = new URL("../src/main.ts", import.meta.url).pathname;
    const child = spawn(process.execPath, [main, "apply", "--dry-run", "--data", data, ...args], {
      env: { ...process.env, DOCKER_SOCKET: socket },
    });
    const out = { stdout: "", stderr: "" };
    for (const k of ["stdout", "stderr"] as const)
      child[k].setEncoding("utf8").on("data", (t: string) => (out[k] += t));
    child.on("error", reject).on("close", (status) => resolve({ status, ...out }));
  });

describe("loge apply --dry-run", () => {
  it("only reads: no write to Docker, no lock, no file and no secret made, also before the first Apply", async () => {
    yaml();
    missingImages = [versions.images.radarr as string, versions.images.helper as string];
    const before = snapshot(dir);
    const r = await dryRun("--json");
    expect(r).toMatchObject({ status: 0, stderr: "" });
    const p = JSON.parse(r.stdout) as Preview;
    expect(p.containers.length).toBeGreaterThan(5);
    expect(p.containers.every((c) => c.change === "create")).toBe(true);
    expect(p.pull.sort()).toEqual([...missingImages].sort());
    expect(p.blocked).toBeUndefined();
    expect(requests.length).toBeGreaterThan(3);
    expect(requests.filter((x) => !x.startsWith("GET "))).toEqual([]);
    expect(snapshot(dir)).toEqual(before);
  }, 30_000);

  it("prints a table, and exits 2 without a loge.yaml", async () => {
    expect((await dryRun()).status).toBe(2);
    yaml();
    containers = applied();
    const r = await dryRun();
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^jellyfin\s+unchanged$/m);
    expect(r.stdout).toContain(`no container to change, ${containers.length} to leave as they are`);
    expect(r.stdout).toContain("the wiring steps after it");
  }, 30_000);

  it("says per container what would happen, and why", async () => {
    yaml();
    containers = applied();
    box("jellyfin").Image = "jellyfin/jellyfin:1.0";
    for (const id of ["jellyfin", "sonarr"]) box(id).Labels = { ...box(id).Labels, "loge.spec-hash": "older" };
    box("prowlarr").State = "exited";
    box("caddy").NetworkSettings = { Networks: { loge: {} } };
    box("qbittorrent").NetworkSettings = { Networks: {} };
    containers = containers.filter((c) => c !== box("radarr"));
    const off = { ...box("sonarr"), Id: "off", Names: ["/loge-bazarr"], Labels: { "loge.service": "bazarr" } };
    containers.push(off, { ...off, Names: ["/loge-discovery"], Labels: { "loge.service": "discovery" } });
    const got = lines(await look());
    expect(got).toMatchObject({
      jellyfin: ["recreate", `new image: jellyfin/jellyfin:1.0 → ${versions.images.jellyfin}`],
      sonarr: ["recreate", "settings changed"],
      prowlarr: ["start", "is exited now"],
      qbittorrent: ["recreate", "is not on Loge's network"],
      radarr: ["create", versions.images.radarr],
      bazarr: ["stop", "switched off; its data is kept"],
      discovery: ["remove", "switched off; it has no data"],
      caddy: ["unchanged", undefined],
    });
  });

  it("shows a changed setting before it is applied", async () => {
    yaml();
    containers = applied();
    yaml({ timezone: "Europe/Vienna" });
    const p = await look();
    expect(lines(p).jellyfin).toEqual(["recreate", "settings changed"]);
    expect(lines(p).caddy).toEqual(["unchanged", undefined]);
  });

  it("warns of a port that another container has, and shows that everything else stays", async () => {
    yaml();
    containers = applied();
    yaml({ plugins: ["core", "downloads", "streaming", "audiobooks"] });
    containers.push({
      Id: "id-wiki",
      Names: ["/wiki"],
      Image: "example/wiki:1",
      State: "running",
      Labels: {},
      Ports: [{ PrivatePort: 80, PublicPort: 13378, Type: "tcp", IP: "0.0.0.0" }],
    });
    const p = await look();
    expect(lines(p).caddy).toEqual(["unchanged", undefined]);
    expect(lines(p).audiobookshelf?.[0]).toBe("create");
    expect(formatPreview(p)).toContain(
      'Port 13378 on this host is in use by container "wiki": `loge apply` would fail for audiobookshelf and leave everything else running. Stop that container or free the port first.',
    );
  });

  it("leaves an adopted service alone and stops Loge's own one", async () => {
    yaml();
    containers = applied();
    yaml({ plugins: ["core", "streaming"], mode: "streaming", adopt: { jellyfin: { container: "films" } } });
    const all = (await look()).containers.filter((c) => c.service === "jellyfin");
    expect(all).toEqual([
      { service: "jellyfin", change: "adopted", detail: "your container films: not recreated, not restarted" },
      { service: "jellyfin", change: "stop", detail: "you adopted your own; its data is kept" },
    ]);
  });

  it("says when Apply would refuse: the services belong to another release", async () => {
    yaml();
    containers = applied();
    new Store(data).set("loge.release", "0.0.1");
    const p = await look();
    expect(p.blocked).toMatch(/the services belong to Loge 0\.0\.1; nothing was changed/);
    expect(formatPreview(p)).toMatch(/^Apply would stop before it changes anything: this is Loge/);
  });
});
