import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { containerSpec, type Service, specHash, versions } from "../src/catalog.ts";
import { loadConfig } from "../src/config.ts";
import { Secrets } from "../src/ctx.ts";
import { type ContainerSummary, Docker } from "../src/docker.ts";
import { type DoctorOpts, doctor, formatChecks, runDoctor } from "../src/doctor.ts";
import { helperLabels } from "../src/helpers.ts";
import { acquireRunLock } from "../src/lock.ts";
import { setOwnImageForTest } from "../src/own-image.ts";
import type { Check, RunSummary } from "../src/panel/runner.ts";
import { services } from "../src/plugins/index.ts";
import { Store } from "../src/secrets.ts";

/** What looking up Loge's own container finds: only a process inside a container finds one. */
const image = vi.hoisted(() => ({ id: undefined as string | undefined }));
vi.mock("../src/own-image.ts", async (original) => {
  const real = await original<typeof import("../src/own-image.ts")>();
  return {
    ...real,
    resolveOwnImage: async () => {
      if (image.id) real.setOwnImageForTest(image.id);
      return image.id;
    },
  };
});

const NOW = Date.parse("2026-11-14T12:00:00Z");
const MIN = 60_000;
const DEBRID_KEY = "dk-7f3a9c2e5b1d4860";
const READS = ["apiVersion", "info", "listContainers", "inspect"];

/** A running container as an Apply leaves it for `svc`. */
function box(svc: Service): ContainerSummary {
  const spec = containerSpec(svc, specHash(svc));
  return {
    Id: `id-${svc.id}`,
    Names: [`/${spec.name}`],
    Image: spec.image,
    State: "running",
    Status: "Up 2 hours",
    Labels: spec.labels,
    Created: Math.floor((NOW - 120 * MIN) / 1000),
    Ports: Object.entries(spec.ports ?? {}).map(([host, port]) => ({
      PrivatePort: Number.parseInt(port, 10),
      PublicPort: Number(host),
      Type: "tcp",
    })),
  };
}

/** A data dir after a first Apply (loge.yaml, generated secrets) and the containers that belong to it. */
function setup(plugins = ["core", "downloads", "streaming", "favourites"]) {
  const dir = mkdtempSync(join(tmpdir(), "loge-doctor-"));
  mkdirSync(join(dir, "secrets"), { mode: 0o700 });
  writeFileSync(join(dir, "secrets", "debrid.key"), `${DEBRID_KEY}\n`);
  writeFileSync(
    join(dir, "loge.yaml"),
    stringify({
      version: 1,
      storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
      mode: "hybrid",
      plugins,
      sources: {
        debrid: { provider: "example", keyFile: join(dir, "secrets", "debrid.key") },
        indexers: ["example-indexer"],
        streamAddons: ["example-addon"],
      },
      admin: { passwordFile: join(dir, "secrets", "admin.pass") },
    }),
  );
  const config = loadConfig(join(dir, "loge.yaml"));
  const store = new Store(dir);
  const wanted = services(config, new Secrets(store, config));
  return { dir, store, wanted, containers: wanted.map(box) };
}

/** A Docker that can only be read; every method doctor touches is recorded. */
function fakeDocker(containers: ContainerSummary[]) {
  const calls: string[] = [];
  const impl: Record<string, unknown> = {
    apiVersion: async () => "1.47",
    info: async () => ({ ServerVersion: "28.3.1", DockerRootDir: "/var/lib/docker" }),
    listContainers: async (label?: string) => {
      const [k, v] = (label ?? "").split("=");
      return containers.filter((c) => !k || c.Labels[k] === v);
    },
    inspect: async () => undefined,
  };
  const docker = new Proxy(impl, {
    get(target, key) {
      calls.push(String(key));
      return target[String(key)];
    },
  }) as unknown as Docker;
  return { docker, calls };
}

const run = (dir: string, containers: ContainerSummary[], over: DoctorOpts = {}) =>
  doctor(dir, {
    docker: fakeDocker(containers).docker,
    now: NOW,
    health: async () => true,
    where: "network",
    freeBytes: () => 50 * 2 ** 30,
    ...over,
  });

const find = (checks: Check[], name: string) => checks.find((c) => c.name === name);
const failed = (checks: Check[]) => checks.filter((c) => !c.ok).map((c) => c.name);

/** Every file below `dir` with its content and times: equal before and after means nothing was written. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      const s = statSync(p);
      if (s.isDirectory()) {
        out[p] = `dir ${s.mode} ${s.mtimeMs}`;
        walk(p);
      } else out[p] = `${s.mode} ${s.mtimeMs} ${readFileSync(p, "base64")}`;
    }
  };
  walk(dir);
  return out;
}

const lastRun = (over: Partial<RunSummary> = {}): RunSummary => ({
  kind: "apply",
  at: new Date(NOW - 30 * MIN).toISOString(),
  seconds: 42,
  failed: 0,
  changed: 3,
  results: [{ service: "jellyfin", step: "container", status: "ok", detail: "unchanged" }],
  ...over,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("loge doctor", () => {
  it("knows the player as wanted in a process of its own, where nothing looked Loge's image up yet", async () => {
    setOwnImageForTest("sha256:own");
    const s = setup(["core", "downloads", "streaming", "player"]);
    expect(s.wanted.map((w) => w.id)).toContain("player");
    setOwnImageForTest(undefined);
    image.id = "sha256:own";
    try {
      expect(failed(await run(s.dir, s.containers))).toEqual([]);
    } finally {
      image.id = undefined;
      setOwnImageForTest(undefined);
    }
  });

  it("names the version of the player, not the id of its image", async () => {
    const id = `sha256:${"cd34".repeat(16)}`;
    setOwnImageForTest(id);
    try {
      const s = setup(["core", "downloads", "streaming", "player"]);
      const player = () => s.containers.find((c) => c.Id === "id-player") as ContainerSummary;
      expect(find(await run(s.dir, s.containers), "Service player")).toMatchObject({
        ok: true,
        detail: expect.stringContaining(`image of Loge ${versions.loge}, the same as the controller's (cd34cd34cd34)`),
      });
      player().Image = `sha256:${"ab12".repeat(16)}`;
      expect(find(await run(s.dir, s.containers), "Service player")?.detail).toContain(
        `image of another Loge build (ab12ab12ab12), the controller runs Loge ${versions.loge}`,
      );
    } finally {
      setOwnImageForTest(undefined);
    }
  });

  it("gives exit 0 for a healthy setup and changes nothing", async () => {
    const s = setup();
    s.store.set("panel.lastRun", lastRun());
    s.store.set("jobs", { favourites: { at: new Date(NOW - 4 * MIN).toISOString(), status: "ok" } });
    const before = snapshot(s.dir);
    const { docker, calls } = fakeDocker(s.containers);
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => void out.push(m));

    const code = await runDoctor(s.dir, {
      docker,
      now: NOW,
      health: async () => true,
      where: "network",
      freeBytes: () => 50 * 2 ** 30,
    });

    expect(out.join("\n")).toContain("checks ok");
    expect(code).toBe(0);
    expect(out.join("\n")).toMatch(
      /^ok +Media server \(Jellyfin\) +running; matches loge\.yaml; image \S+; health URL answers$/m,
    );
    expect(out.join("\n")).toMatch(/^ok +Docker +Docker 28\.3\.1, API 1\.47, root dir \/var\/lib\/docker$/m);
    expect(out.join("\n")).toMatch(/^ok +Last run +apply on 2026-11-14 11:30 UTC \(30 min ago\): 0 failed, 3 changed/m);
    expect(out.join("\n")).toMatch(/^ok +Job favourites +ok 4 min ago$/m);
    expect(snapshot(s.dir)).toEqual(before);
    expect([...new Set(calls)].filter((c) => !READS.includes(c))).toEqual([]);
  });

  it("lists what loge.yaml says without secrets or source names", async () => {
    const s = setup();
    const c = find(await run(s.dir, s.containers), "loge.yaml");
    expect(c?.ok).toBe(true);
    expect(c?.detail).toBe(
      "mode hybrid; plugins core, downloads, streaming, favourites; content movies, series; " +
        "storage: media /srv/media, downloads /srv/media/downloads, as uid 1000:1000; access lan; transcoding none; " +
        "sources: debrid account (key file present), 1 indexers, 1 stream add-ons",
    );
    expect(c?.detail).not.toContain("example-");
  });

  it("names an unknown time zone and still checks everything else", async () => {
    const s = setup();
    const path = join(s.dir, "loge.yaml");
    writeFileSync(path, `${readFileSync(path, "utf8")}timezone: Europe/Zurch\n`);
    const store = new Store(s.dir);
    const c = loadConfig(path);
    const checks = await run(s.dir, services(c, new Secrets(store, c)).map(box));
    expect(failed(checks)).toEqual(["Time zone"]);
    expect(find(checks, "Time zone")?.detail).toMatch(/^"Europe\/Zurch" is not a time zone; .*run in UTC\.$/);
  });

  it("names host names that cannot be used and still checks everything else", async () => {
    const s = setup();
    const path = join(s.dir, "loge.yaml");
    const raw = parse(readFileSync(path, "utf8"));
    raw.access = { mode: "domain", domain: "example.org", hosts: { jellyfin: "watch tv" } };
    writeFileSync(path, stringify(raw));
    const store = new Store(s.dir);
    const c = loadConfig(path);
    const checks = await run(s.dir, services(c, new Secrets(store, c)).map(box));
    expect(failed(checks)).toEqual(["Host names"]);
    expect(find(checks, "Host names")?.detail).toMatch(/"watch tv" is not a host name; .*LAN keep working\.$/);
  });

  it("names a trusted proxy that lets strangers in, only where it counts", async () => {
    const s = setup();
    const path = join(s.dir, "loge.yaml");
    const raw = parse(readFileSync(path, "utf8"));
    raw.player = { trustedProxies: ["0.0.0.0/0", "192.168.20.10"] };
    raw.plugins = [...raw.plugins, "player"];
    const proxies = async (mode: string) => {
      writeFileSync(path, stringify({ ...raw, access: { mode } }));
      return find(await run(s.dir, s.containers), "Trusted proxies");
    };
    expect(await proxies("lan")).toBeUndefined();
    expect((await proxies("proxy"))?.detail).toMatch(/^"0\.0\.0\.0\/0" is too wide: [^;]*own address\.$/);
  });

  it("reports a missing container", async () => {
    const s = setup();
    const checks = await run(
      s.dir,
      s.containers.filter((c) => c.Id !== "id-radarr"),
    );
    expect(failed(checks)).toEqual(["Service radarr"]);
    expect(find(checks, "Service radarr")?.detail).toBe("no container: run Apply");
  });

  it("reports a container whose spec no longer matches loge.yaml, and one on another image", async () => {
    const s = setup();
    const sonarr = s.containers.find((c) => c.Id === "id-sonarr") as ContainerSummary;
    sonarr.Labels = { ...sonarr.Labels, "loge.spec-hash": "0000000000000000" };
    const jellyfin = s.containers.find((c) => c.Id === "id-jellyfin") as ContainerSummary;
    jellyfin.Image = "jellyfin/jellyfin:1.0";
    const checks = await run(s.dir, s.containers);
    expect(failed(checks)).toEqual(["Service jellyfin", "Service sonarr"]);
    expect(find(checks, "Service sonarr")?.detail).toMatch(/^differs from loge\.yaml: run Apply; running; image /);
    expect(find(checks, "Service jellyfin")?.detail).toMatch(
      /^image jellyfin\/jellyfin:1\.0, this Loge pins jellyfin\//,
    );
  });

  it("does not fail a container that Docker lists by image ID because the tag was pulled again", async () => {
    const s = setup();
    const jellyfin = s.containers.find((c) => c.Id === "id-jellyfin") as ContainerSummary;
    jellyfin.Image = `sha256:${"ab12".repeat(16)}`;
    const checks = await run(s.dir, s.containers);
    expect(failed(checks)).toEqual([]);
    expect(find(checks, "Service jellyfin")?.detail).toMatch(
      /image jellyfin\/\S+ \(an earlier pull of that tag, ab12ab12ab12\)/,
    );
  });

  it("reports a health URL that does not answer, and a container that is not running", async () => {
    const s = setup();
    const prowlarr = s.containers.find((c) => c.Id === "id-prowlarr") as ContainerSummary;
    prowlarr.State = "exited";
    prowlarr.Status = "Exited (1) 5 minutes ago";
    const asked: string[] = [];
    const checks = await run(s.dir, s.containers, {
      health: async (url) => {
        asked.push(url);
        return !url.startsWith("http://jellyfin:");
      },
    });
    expect(failed(checks)).toEqual(["Service jellyfin", "Service prowlarr"]);
    expect(find(checks, "Service jellyfin")?.detail).toMatch(
      /^health URL does not answer \(http:\/\/jellyfin:8096\/health\); running; matches loge\.yaml/,
    );
    expect(find(checks, "Service prowlarr")?.detail).toMatch(
      /^not running \(Exited \(1\) 5 minutes ago\): see docker logs loge-prowlarr; matches loge\.yaml/,
    );
    // a stopped container is not asked, the others by their name on the loge network
    expect(asked).toContain("http://radarr:7878/ping");
    expect(asked.some((u) => u.includes("prowlarr"))).toBe(false);
  });

  it("skips the health checks where the services cannot be reached, and says how to include them", async () => {
    const s = setup();
    const health = vi.fn(async () => false);
    const checks = await run(s.dir, s.containers, { where: "outside", health });
    expect(health).not.toHaveBeenCalled();
    expect(failed(checks)).toEqual([]);
    expect(find(checks, "Health checks")?.detail).toContain("--network loge");
    // on the host only published ports can be asked
    const asked: string[] = [];
    await run(s.dir, s.containers, {
      where: "host",
      health: async (u) => {
        asked.push(u);
        return true;
      },
    });
    expect(asked).toContain("http://127.0.0.1:8096/health");
    expect(asked.every((u) => u.startsWith("http://127.0.0.1:"))).toBe(true);
  });

  it("reports a loge.yaml that does not parse, and still lists the containers", async () => {
    const s = setup();
    writeFileSync(
      join(s.dir, "loge.yaml"),
      "version: 1\nsources:\n  indexers: [{ name: x, cookie: sesam-oeffne-dich\n",
    );
    const checks = await run(s.dir, s.containers);
    const c = find(checks, "loge.yaml");
    expect(c?.ok).toBe(false);
    expect(c?.detail).toMatch(/line \d+, column \d+/);
    expect(JSON.stringify(checks)).not.toContain("sesam-oeffne-dich");
    expect(find(checks, "Service jellyfin")).toEqual({
      name: "Service jellyfin",
      ok: true,
      detail: "Up 2 hours (not compared: no usable loge.yaml)",
    });

    writeFileSync(
      join(s.dir, "loge.yaml"),
      stringify({ version: 1, storage: { media: "/etc", downloads: "/d" }, admin: { passwordFile: "/x" } }),
    );
    const invalid = find(await run(s.dir, s.containers), "loge.yaml");
    expect(invalid?.ok).toBe(false);
    expect(invalid?.detail).toContain("storage.media: /etc is a system path");
  });

  it("reports a last run with a failed step, one row per step", async () => {
    const s = setup();
    s.store.set(
      "panel.lastRun",
      lastRun({
        failed: 2,
        results: [
          { service: "jellyfin", step: "container", status: "ok" },
          {
            service: "radarr",
            step: "root folder",
            status: "failed",
            detail: "POST /api/v3/rootfolder → 400 no access",
          },
        ],
        checks: [
          { name: "services healthy", ok: true, detail: "8 services" },
          { name: "probe title plays", ok: false, detail: "no title found" },
        ],
      }),
    );
    const checks = await run(s.dir, s.containers);
    // the probe's result is the playback test's, not a row of its own
    expect(failed(checks)).toEqual(["Playback test", "Last run", "Last run: radarr / root folder"]);
    expect(find(checks, "Last run")?.detail).toMatch(/^apply on 2026-11-14 11:30 UTC \(30 min ago\): 2 failed/);
    expect(find(checks, "Last run: radarr / root folder")?.detail).toBe("POST /api/v3/rootfolder → 400 no access");
    expect(find(checks, "Playback test")?.detail).toBe(
      "no title played in the final test on 2026-11-14 11:30 UTC (30 min ago): no title found",
    );
  });

  it("has one row for a service that does not run, with what the last run found", async () => {
    const s = setup();
    const why = "jellyfin keeps restarting (3 restarts, last exit code 139); 11 steps that need it were skipped";
    s.store.set(
      "panel.lastRun",
      lastRun({ failed: 1, results: [{ service: "jellyfin", step: "health", status: "failed", detail: why }] }),
    );
    const containers = s.containers.map((c) =>
      c.Labels["loge.service"] === "jellyfin" ? { ...c, State: "restarting", Status: "Restarting (139) 5 s ago" } : c,
    );
    const checks = await run(s.dir, containers);
    expect(failed(checks)).toEqual(["Service jellyfin", "Last run"]);
    expect(find(checks, "Service jellyfin")?.detail).toMatch(/^not running \(Restarting \(139\) 5 s ago\)/);
    expect(find(checks, "Service jellyfin")?.detail).toContain(`. The last run said: ${why}`);
    // it runs again: what is left of it is the last run's
    expect(failed(await run(s.dir, s.containers))).toEqual(["Last run", "Last run: jellyfin / health"]);
  });

  it("names a run from the command line as such", async () => {
    const s = setup();
    s.store.set("panel.lastRun", lastRun({ source: "cli" }));
    const checks = await run(s.dir, s.containers);
    expect(find(checks, "Last run")?.detail).toMatch(/^apply from the command line on 2026-11-14 11:30 UTC/);
    s.store.set("panel.lastRun", undefined);
    expect(find(await run(s.dir, s.containers), "Last run")?.detail).toBe("no Apply or Test has been recorded yet");
  });

  it("says when a message about a job did not arrive, without the address", async () => {
    const s = setup();
    const path = join(s.dir, "loge.yaml");
    writeFileSync(path, `${readFileSync(path, "utf8")}\nnotify: { url: https://push.example/topic-secret }\n`);
    s.store.set("notify", { last: { at: new Date(NOW - MIN).toISOString(), ok: true } });
    expect(find(await run(s.dir, s.containers), "Messages")).toBeUndefined();
    const last = { at: new Date(NOW - MIN).toISOString(), ok: false, detail: "the receiver answered 403" };
    s.store.set("notify", { last });
    const checks = await run(s.dir, s.containers);
    expect(find(checks, "Messages")).toMatchObject({ ok: false, detail: expect.stringContaining("answered 403") });
    expect(JSON.stringify(checks)).not.toContain("topic-secret");
  });

  it("never prints a debrid key, a generated secret or an apikey= value", async () => {
    const s = setup();
    const radarrKey = readFileSync(join(s.dir, "secrets", "radarr.apikey"), "utf8").trim();
    writeFileSync(join(s.dir, "secrets", "nas.pass"), "hunter2-nas\n");
    s.store.set(
      "panel.lastRun",
      lastRun({
        failed: 4,
        results: [
          { service: "example", step: "debrid account", status: "failed", detail: `key ${DEBRID_KEY} was rejected` },
          {
            service: "radarr",
            step: "wire",
            status: "failed",
            detail: `GET http://radarr:7878/api/v3/system/status?apikey=abc123XYZ → 401, also apikey=plain456 and X-Api-Key: ${radarrKey}`,
          },
          {
            service: "storage",
            step: "write test",
            status: "failed",
            detail: "failed to mount: username=me,password=hunter2-nas,vers=3.0 token: tok789",
          },
        ],
      }),
    );
    s.store.set("jobs", {
      favourites: { at: new Date(NOW - MIN).toISOString(), status: "failed", detail: `401 with ${radarrKey}` },
    });
    const checks = await run(s.dir, s.containers);
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => void out.push(m));
    const opts: DoctorOpts = {
      docker: fakeDocker(s.containers).docker,
      now: NOW,
      health: async () => true,
      where: "network",
      freeBytes: () => 50 * 2 ** 30,
    };
    expect(await runDoctor(s.dir, opts)).toBe(1);
    expect(await runDoctor(s.dir, { ...opts, json: true })).toBe(1);
    for (const text of [JSON.stringify(checks), formatChecks(checks), ...out]) {
      for (const secret of [DEBRID_KEY, radarrKey, "abc123XYZ", "plain456", "hunter2-nas", "tok789"])
        expect(text).not.toContain(secret);
    }
    expect(find(checks, "Last run: example / debrid account")?.detail).toBe("key *** was rejected");
    expect(find(checks, "Last run: radarr / wire")?.detail).toContain("?apikey=*** → 401");
    expect(find(checks, "Job favourites")).toEqual({
      name: "Job favourites",
      ok: false,
      detail: "failed 1 min ago: 401 with ***. Next try in 4 min while the panel runs",
    });
    // --json is the list of checks and nothing else
    expect(JSON.parse(out[1] ?? "")).toEqual(JSON.parse(JSON.stringify(checks)));
  });

  it("lists a stopped container of a switched-off plugin as info, a running one as a difference", async () => {
    const s = setup();
    const full = s.containers;
    // the same host with every optional part switched off: only Jellyfin is wanted now
    const core = setup(["core"]);
    // Jellyfin and Caddy in front of it stay
    const rest = full.filter((c) => c.Id !== "id-jellyfin" && c.Id !== "id-caddy");
    for (const c of rest) c.State = "exited";
    const jellyfin = core.containers.find((c) => c.Id === "id-jellyfin") as ContainerSummary;
    const caddy = core.containers.find((c) => c.Id === "id-caddy") as ContainerSummary;
    const stopped = await run(core.dir, [jellyfin, caddy, ...rest]);
    expect(failed(stopped)).toEqual([]);
    expect(find(stopped, "Service radarr")?.detail).toBe("stopped: its plugin is switched off (its data is kept)");

    (rest.find((c) => c.Id === "id-radarr") as ContainerSummary).State = "running";
    const running = await run(core.dir, [jellyfin, caddy, ...rest]);
    expect(failed(running)).toEqual(["Service radarr"]);
    expect(find(running, "Service radarr")?.detail).toContain("run Apply to stop it");
  });

  it("flags a failed job and one that is long overdue", async () => {
    const s = setup();
    s.store.set("jobs", { favourites: { at: new Date(NOW - 20 * MIN).toISOString(), status: "ok" } });
    const overdue = find(await run(s.dir, s.containers), "Job favourites");
    expect(overdue).toEqual({
      name: "Job favourites",
      ok: false,
      detail: "ok 20 min ago. It is due every 5 min: is the panel running?",
    });
    s.store.set("jobs", {});
    expect(find(await run(s.dir, s.containers), "Job favourites")).toEqual({
      name: "Job favourites",
      ok: true,
      detail: "has not run yet (due every 5 min)",
    });
  });

  it("names the clock for a job that seems to have run in the future (#62)", async () => {
    const s = setup();
    const at = (ms: number) =>
      s.store.set("jobs", { favourites: { at: new Date(NOW + ms).toISOString(), status: "ok" } });
    at(3 * 60 * MIN);
    expect(find(await run(s.dir, s.containers), "Job favourites")).toEqual({
      name: "Job favourites",
      ok: false,
      detail:
        "ok 3 h from now. That is in the future, so this server's clock was moved back since. The job runs again within a minute or two while the panel runs.",
    });
    at(MIN / 4); // an ordinary correction of the clock
    expect(find(await run(s.dir, s.containers), "Job favourites")).toMatchObject({ ok: true, detail: "ok just now" });
  });

  it("reports leftover helpers by the cleanup's rule and removes nothing", async () => {
    const s = setup();
    const helper = (name: string, state: string, agoMs: number, labels: Record<string, string>): ContainerSummary => ({
      Id: `id-${name}`,
      Names: [`/${name}`],
      Image: "busybox",
      State: state,
      Status: state === "running" ? "Up 1 minute" : "Exited (0) 30 minutes ago",
      Labels: labels,
      Created: Math.floor((NOW - agoMs) / 1000),
    });
    const atWork = helper("loge-helper-busy", "running", MIN, helperLabels(120_000, NOW - MIN));
    const { docker, calls } = fakeDocker([...s.containers, atWork]);
    const fine = await run(s.dir, [], { docker });
    expect(find(fine, "Leftovers")).toEqual({
      name: "Leftovers",
      ok: true,
      detail: "none; at work right now: loge-helper-busy (Up 1 minute)",
    });

    const old = helper("loge-helper-old", "exited", 30 * MIN, { "loge.helper": "true" });
    const left = fakeDocker([...s.containers, atWork, old]);
    const checks = await run(s.dir, [], { docker: left.docker });
    expect(failed(checks)).toEqual(["Leftovers"]);
    expect(find(checks, "Leftovers")?.detail).toBe(
      "1 helper container left behind by an interrupted run: loge-helper-old (Exited (0) 30 minutes ago). The next Apply or panel start removes them.",
    );
    expect([...new Set([...calls, ...left.calls])].filter((c) => !READS.includes(c))).toEqual([]);
  });

  it("names the container that holds a port Loge needs", async () => {
    const s = setup();
    // since UX4 Caddy publishes Jellyfin's port 8096 on the LAN
    const others = s.containers.filter((c) => c.Id !== "id-caddy");
    const other: ContainerSummary = {
      Id: "id-other",
      Names: ["/other-media-server"],
      Image: "example/server:1",
      State: "running",
      Labels: {},
      Ports: [{ PrivatePort: 8096, PublicPort: 8096, Type: "tcp" }],
    };
    const checks = await run(s.dir, [...others, other]);
    expect(failed(checks)).toEqual(["Service caddy", "Ports"]);
    expect(find(checks, "Ports")?.detail).toContain(
      'port 8096 (caddy) is published by container "other-media-server". Stop that container or free the port, then run Apply.',
    );
    // Loge's own running container holding its port is no conflict
    expect(find(await run(s.dir, s.containers), "Ports")?.ok).toBe(true);
  });

  it("says which service's port the front door runs without, and that Apply opens it", async () => {
    const s = setup();
    const caddy = s.wanted.find((w) => w.id === "caddy") as Service;
    const without = box(caddy.front?.without(new Set([7878])) as Service);
    s.store.set("front.leftOut", [7878]);
    const rest = s.containers.filter((c) => c.Id !== "id-caddy");
    const holder: ContainerSummary = {
      Id: "id-wiki",
      Names: ["/wiki"],
      Image: "example/wiki:1",
      State: "running",
      Labels: {},
      Ports: [{ PrivatePort: 80, PublicPort: 7878, Type: "tcp" }],
    };
    const checks = await run(s.dir, [...rest, without, holder]);
    expect(failed(checks)).toEqual(["Ports"]);
    expect(find(checks, "Ports")?.detail).toBe(
      'port 7878 (radarr) is not open: container "wiki" publishes it. Stop that container or free the port, then run Apply.',
    );
    // a program on the host, or free by now: from here nobody can tell
    expect(find(await run(s.dir, [...rest, without]), "Ports")?.detail).toContain("it was taken at the last Apply");
  });

  it("says when a run is going, without touching its lock", async () => {
    const s = setup();
    const lock = acquireRunLock(s.dir, "panel apply");
    try {
      const raw = readFileSync(join(s.dir, "run.lock"), "utf8");
      const checks = await run(s.dir, s.containers, { now: Date.now() });
      expect(find(checks, "Run lock")?.ok).toBe(true);
      expect(find(checks, "Run lock")?.detail).toMatch(/^panel apply is running since \d\d:\d\d on /);
      expect(readFileSync(join(s.dir, "run.lock"), "utf8")).toBe(raw);
    } finally {
      lock.release();
    }
    expect(find(await run(s.dir, s.containers), "Run lock")).toBeUndefined();
  });

  it("still reports on /data when Docker cannot be reached", async () => {
    const s = setup();
    const down = {
      apiVersion: () =>
        Promise.reject(Object.assign(new Error("connect ENOENT /var/run/docker.sock"), { code: "ENOENT" })),
    } as unknown as Docker;
    const checks = await run(s.dir, [], { docker: down });
    expect(failed(checks)).toEqual(["Docker", "Services"]);
    expect(find(checks, "Docker")?.detail).toBe("cannot reach Docker: connect ENOENT /var/run/docker.sock");
    const missing = find(await run(s.dir, [], { docker: new Docker(join(s.dir, "no.sock")) }), "Docker");
    expect(missing?.detail).toMatch(/^cannot reach Docker: there is no socket at .* -v \/var\/run\/docker\.sock:/);
    expect(find(checks, "loge.yaml")?.ok).toBe(true);
    // a daemon Loge cannot talk to says so in its own words
    const old = { apiVersion: () => Promise.reject(new Error("Docker Engine with API 1.30 is too old for Loge")) };
    const tooOld = await run(s.dir, [], { docker: old as unknown as Docker });
    expect(find(tooOld, "Docker")?.detail).toBe("Docker Engine with API 1.30 is too old for Loge");
  });

  it("warns below Docker 28 without failing the check (#27)", async () => {
    const s = setup();
    const { docker } = fakeDocker(s.containers);
    const old = new Proxy(docker, {
      get: (t, k) =>
        k === "info"
          ? async () => ({ ServerVersion: "27.5.1", DockerRootDir: "/var/lib/docker" })
          : (t as unknown as Record<string | symbol, unknown>)[k],
    });
    const d = find(await run(s.dir, s.containers, { docker: old }), "Docker");
    expect(d?.ok).toBe(true);
    expect(d?.detail).toMatch(/Warning: Docker 27\.5\.1 is older than 28 /);
    expect(find(await run(s.dir, s.containers), "Docker")?.detail).not.toContain("Warning");
  });

  it("creates nothing in an empty data dir, and names secrets that do not exist yet", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-doctor-"));
    const empty = await run(dir, []);
    expect(readdirSync(dir)).toEqual([]);
    expect(failed(empty)).toEqual(["loge.yaml"]);
    expect(find(empty, "loge.yaml")?.detail).toContain("the setup in the panel is not finished");
    expect(find(empty, "Last run")?.ok).toBe(true);

    // loge.yaml written by the panel, Apply not run yet: the api keys are not there and must not be made here
    const s = setup();
    writeFileSync(join(dir, "loge.yaml"), readFileSync(join(s.dir, "loge.yaml")));
    const checks = await run(dir, []);
    expect(readdirSync(dir)).toEqual(["loge.yaml"]);
    expect(find(checks, "Secrets")?.ok).toBe(false);
    expect(find(checks, "Secrets")?.detail).toContain("radarr.apikey");
    expect(find(checks, "Service radarr")?.detail).toBe("no container: run Apply");

    const gone = await run(join(dir, "nowhere"), []);
    expect(find(gone, "Data folder")?.detail).toContain("does not exist");
  });

  it("flags a data folder that is almost full or cannot be written", async () => {
    const s = setup();
    const full = find(await run(s.dir, s.containers, { freeBytes: () => 200 * 2 ** 20 }), "Data folder");
    expect(full).toEqual({ name: "Data folder", ok: false, detail: `${s.dir} is writable, 0.2 GB free: almost full` });
    expect(find(await run(s.dir, s.containers), "Data folder")?.detail).toBe(`${s.dir} is writable, 50 GB free`);
    const tight = find(await run(s.dir, s.containers, { freeBytes: () => 4 * 2 ** 30 }), "Data folder");
    expect(tight?.ok).toBe(true);
    expect(tight?.detail).toContain("4.0 GB free: little room, a film that Jellyfin has to convert");
    if (process.getuid?.() === 0) return; // root may write anywhere
    chmodSync(s.dir, 0o555);
    try {
      const locked = find(await run(s.dir, s.containers), "Data folder");
      expect(locked?.ok).toBe(false);
      expect(locked?.detail).toContain(`Loge cannot write ${s.dir} (no permission for uid ${process.getuid?.()})`);
    } finally {
      chmodSync(s.dir, 0o755);
    }
    // the lock of state.json: one Loge may not write cannot keep other processes out (src/secrets.ts)
    const lock = join(s.dir, "state.json.lock");
    writeFileSync(lock, "");
    chmodSync(lock, 0o400);
    const noLock = find(await run(s.dir, s.containers), "Data folder");
    expect(noLock?.ok).toBe(false);
    expect(noLock?.detail).toContain(`Loge cannot write ${lock} (no permission for uid ${process.getuid?.()})`);
  });

  it("does not quote a broken state.json", async () => {
    const s = setup();
    writeFileSync(join(s.dir, "state.json"), '{"aiostreams":{"encryptedPassword":"topsecretvalue"');
    const checks = await run(s.dir, s.containers);
    expect(failed(checks)).toEqual(["state.json"]);
    expect(find(checks, "state.json")?.detail).toContain(`${join(s.dir, "state.json")} cannot be read as JSON (`);
    expect(find(checks, "state.json")?.detail).toContain("loge import");
    expect(JSON.stringify(checks)).not.toContain("topsecretvalue");
  });

  it("names empty secret files and changes nothing", async () => {
    const s = setup();
    writeFileSync(join(s.dir, "secrets", "radarr.apikey"), "\n");
    writeFileSync(join(s.dir, "secrets", "leftover.tmp"), "");
    const before = snapshot(s.dir);
    const checks = await run(s.dir, s.containers);
    expect(snapshot(s.dir)).toEqual(before);
    expect(find(checks, "Secret files")?.ok).toBe(false);
    expect(find(checks, "Secret files")?.detail).toMatch(/^empty, probably cut short by a crash: radarr\.apikey in /);
    // the services cannot be worked out either: Store.secret() refuses the empty file instead of making a new key
    expect(find(checks, "Services")?.detail).toContain(`${join(s.dir, "secrets", "radarr.apikey")} is empty`);
  });
});

describe("the media folder right now", () => {
  const known = { media: "/srv/media", own: ["/media/Movies", "/media/TV"], files: true };
  /** `seen`: what the helper finds; `inside`: what a service's container says about its /media */
  async function look(seen: { code: number; output: string } | "missing" | "hangs", inside = "") {
    const { dir, store, containers } = setup();
    store.setAll({ "storage.folders": known, "panel.lastRun": lastRun() });
    const { docker } = fakeDocker(containers);
    const mounts: unknown[] = [];
    const more = {
      hasImage: async () => true,
      listVolumes: async () => [],
      exec: async () => ({ code: 0, output: inside }),
      runOnce: async (...a: unknown[]) => {
        mounts.push(a[6]);
        if (seen === "missing")
          throw new Error('invalid mount config for type "bind": bind source path does not exist: /srv/media');
        if (seen === "hangs") return new Promise(() => {});
        return seen;
      },
    };
    const both = new Proxy(more, {
      get: (t, k) => t[k as keyof typeof t] ?? (docker as unknown as Record<PropertyKey, unknown>)[k],
    }) as unknown as Docker;
    const check = find(await run(dir, containers, { docker: both }), "Storage");
    // a folder that is not there must not come into being by looking at it
    for (const m of mounts) expect(m).toEqual({ mustExist: true });
    return check;
  }

  it("is a failure when the folders of the last Apply are gone, whatever that run said", async () => {
    for (const seen of ["missing", { code: 0, output: "BARE\nSEEN\n" }] as const)
      expect(await look(seen)).toMatchObject({
        ok: false,
        detail: expect.stringMatching(/\/srv\/media has lost the folders of the last Apply \(Movies, TV\)/),
      });
    const there = { code: 0, output: "HAVE /media/TV\nSEEN\n" };
    expect((await look(there))?.detail).not.toMatch(/has lost|started before/);
    expect((await look({ code: 137, output: "" }))?.detail).not.toMatch(/has lost/);
    expect(await look(there, "EMPTY\n")).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/jellyfin.* started before its disk was mounted/),
    });
  });

  it("is a failure when it does not answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const r = look("hangs");
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
      for (let i = 0; i < 50; i++) await vi.advanceTimersByTimeAsync(1000);
      expect(await r).toMatchObject({ ok: false, detail: expect.stringMatching(/did not answer within 20 s/) });
    } finally {
      vi.useRealTimers();
    }
  });
});
