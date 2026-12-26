import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { versions } from "../src/catalog.ts";
import type { Docker } from "../src/docker.ts";
import { notesUrl } from "../src/releases.ts";
import type { Store } from "../src/secrets.ts";
import {
  checkReleases,
  composeOf,
  copiedVolumes,
  diffVersions,
  endpointsOf,
  finishPlan,
  history,
  type Inspect,
  likeSpec,
  listTags,
  mountsWithData,
  type Plan,
  parseRef,
  readPlan,
  repoOf,
  rollbackTarget,
  snapshotter,
  updateSpaceCheck,
  writePlan,
} from "../src/update.ts";
import { backupData } from "../src/update-copy.ts";

describe("image names", () => {
  it("links release notes to the source repository, also when the package has another name", () => {
    expect(notesUrl(parseRef("ghcr.io/loge-media/loge-server:0.3.0"), "0.3.0")).toBe(
      "https://github.com/loge-media/loge/releases/tag/v0.3.0",
    );
    expect(notesUrl(parseRef("ghcr.io/someone/fork:0.3.0"), "0.3.0")).toBe(
      "https://github.com/someone/fork/releases/tag/v0.3.0",
    );
    expect(notesUrl(parseRef("registry.lan:5000/loge:0.3.0"), "0.3.0")).toBeUndefined();
  });

  it("splits registry, name and tag like docker does", () => {
    expect(parseRef("ghcr.io/loge-media/loge-server:0.2.0")).toEqual({
      registry: "ghcr.io",
      name: "loge-media/loge-server",
      tag: "0.2.0",
    });
    expect(parseRef("10.0.0.5:5000/loge:1.2.3")).toEqual({ registry: "10.0.0.5:5000", name: "loge", tag: "1.2.3" });
    expect(parseRef("busybox")).toEqual({ registry: "docker.io", name: "library/busybox", tag: "latest" });
    expect(parseRef("jellyfin/jellyfin:12.2@sha256:abc")).toEqual({
      registry: "docker.io",
      name: "jellyfin/jellyfin",
      tag: "12.2",
    });
    expect(repoOf(parseRef("busybox:1"))).toBe("busybox");
    expect(repoOf(parseRef("localhost:5000/a/b:1"))).toBe("localhost:5000/a/b");
  });
});

describe("what a release changes", () => {
  it("lists changed pins by tag and plugin versions", () => {
    const next = structuredClone(versions);
    next.loge = "9.9.9";
    next.images.radarr = "lscr.io/linuxserver/radarr:99.0.0";
    next.images.jellyfin = "other/jellyfin:1";
    delete next.images.flaresolverr;
    next.images.newthing = "x/y:1";
    const gelato = next.jellyfinPlugins.gelato;
    if (gelato) gelato.version = "9.0.0.0";
    const d = diffVersions(versions, next);
    expect(d).toContainEqual({ what: "radarr", from: versions.images.radarr?.split(":").pop(), to: "99.0.0" });
    expect(d).toContainEqual({ what: "jellyfin", from: versions.images.jellyfin, to: "other/jellyfin:1" });
    expect(d).toContainEqual({ what: "flaresolverr", from: versions.images.flaresolverr, to: undefined });
    expect(d).toContainEqual({ what: "newthing", from: undefined, to: "x/y:1" });
    expect(d.find((x) => x.what.includes("Gelato"))?.to).toBe("9.0.0.0");
    expect(diffVersions(versions, versions)).toEqual([]);
  });
});

describe("a controller that Compose made", () => {
  const labels = {
    "com.docker.compose.project": "media",
    "com.docker.compose.service": "loge",
    "com.docker.compose.image": "sha256:old",
    "com.docker.compose.project.config_files": "/srv/stacks/media/compose.yml",
  };
  const made = (Image: string, Labels?: Record<string, string>, tag = "1.2.3") =>
    composeOf({ Image, Config: { Image: `r.example:5000/loge:${tag}`, Labels } } as never);

  it("is recognised by its labels, and so is a swap behind Compose's back", () => {
    const files = "/srv/stacks/media/compose.yml";
    expect(made("sha256:old", labels)).toEqual({ project: "media", service: "loge", files, swapped: false });
    expect(made("sha256:new", labels)?.swapped).toBe(true);
    // the panel only ever swaps to a version; :latest renewed by another tool is what the file says, too
    expect(made("sha256:new", labels, "latest")?.swapped).toBe(false);
    expect(made("sha256:new", { ...labels, "com.docker.compose.project.config_files": "/a.yml,/b.yml" })?.files).toBe(
      "/a.yml, /b.yml",
    );
    const { "com.docker.compose.image": _, ...older } = labels;
    expect(made("sha256:new", older)?.swapped).toBe(false);
  });

  it("is not one started with docker run", () => {
    expect(made("sha256:old")).toBeUndefined();
    expect(made("sha256:old", { mine: "1" })).toBeUndefined();
  });
});

describe("the new controller container", () => {
  it("keeps what the user set and leaves the image defaults to the new image", () => {
    const old = {
      Id: "x",
      Name: "/loge",
      Image: "sha256:old",
      Config: {
        Image: "ghcr.io/loge-media/loge-server:0.2.0",
        Env: ["PATH=/usr/bin", "NODE_ENV=production", "LOGE_PORT=9000", "TZ=Europe/Zurich"],
        Cmd: ["serve"],
        Entrypoint: ["node", "/app/src/main.ts"],
        Labels: { "org.opencontainers.image.version": "0.2.0", mine: "1" },
        ExposedPorts: { "8080/tcp": {} },
      },
      HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock", "loge-data:/data"], NetworkMode: "bridge" },
      Mounts: [],
      State: { Running: true, Status: "running" },
    };
    const image = {
      Env: ["PATH=/usr/bin", "NODE_ENV=production"],
      Cmd: ["serve"],
      Entrypoint: ["node", "/app/src/main.ts"],
      Labels: { "org.opencontainers.image.version": "0.2.0" },
    };
    const spec = likeSpec(old, image, "ghcr.io/loge-media/loge-server:0.3.0");
    expect(spec.Image).toBe("ghcr.io/loge-media/loge-server:0.3.0");
    expect(spec.Env).toEqual(["LOGE_PORT=9000", "TZ=Europe/Zurich"]);
    expect(spec.Cmd).toBeUndefined();
    expect(spec.Entrypoint).toBeUndefined();
    expect(spec.Labels).toEqual({ mine: "1" });
    expect(spec.HostConfig).toBe(old.HostConfig);
    expect(likeSpec({ ...old, Config: { ...old.Config, Cmd: ["apply"] } }, image, "x").Cmd).toEqual(["apply"]);
  });
});

describe("what is mounted at /data, for the next container", () => {
  const NAME = "4f".repeat(32);
  const SOCK = "/var/run/docker.sock:/var/run/docker.sock";
  const at = (HostConfig: Inspect["HostConfig"], Name = NAME, Type = "volume") =>
    mountsWithData({ HostConfig, Mounts: [{ Type, Name, Source: "/x", Destination: "/data" }] }, "/data/");

  it("names the volume Docker made by itself", () => {
    const named = { Binds: [SOCK, `${NAME}:/data`], Mounts: null };
    expect(at({ Binds: [SOCK] })).toEqual(named);
    expect(at({ Binds: [SOCK, "/data"], Mounts: [] })).toEqual(named);
    const cache = { Type: "volume", Source: "c", Target: "/cache" };
    expect(at({ Binds: [SOCK], Mounts: [{ Type: "volume", Target: "/data" }, cache] })).toEqual({
      ...named,
      Mounts: [cache],
    });
    expect(at({})).toEqual({ Binds: [`${NAME}:/data`], Mounts: null });
  });

  it("leaves a mount with a name, and a folder, as they were written", () => {
    for (const HostConfig of [
      { Binds: [SOCK, "loge-data:/data:rw"], Mounts: null },
      { Binds: null, Mounts: [{ Type: "volume", Source: "loge-data", Target: "/data" }] },
    ])
      expect(at(HostConfig, "loge-data")).toEqual(HostConfig);
    const folder = { Binds: ["/srv/loge:/data"], Mounts: null };
    expect(at(folder, undefined, "bind")).toEqual(folder);
    expect(mountsWithData({ HostConfig: {}, Mounts: [] }, "/data")).toEqual({ Binds: null, Mounts: null });
  });
});

describe("the networks of the new controller container", () => {
  const ID = "0123456789abcdef0123456789abcdef";
  type Networks = NonNullable<NonNullable<Parameters<typeof endpointsOf>[0]["NetworkSettings"]>["Networks"]>;
  const on = (mode: string, Networks: Networks) => ({
    Id: ID,
    Name: "/loge",
    Image: "sha256:old",
    Config: { Image: "loge" },
    HostConfig: { NetworkMode: mode, RestartPolicy: { Name: "unless-stopped" } },
    Mounts: [],
    State: { Running: true, Status: "running" },
    NetworkSettings: { Networks },
  });
  /** As `docker inspect` shows it: what was asked for between what Docker assigned. */
  const assigned: Networks[string] & Record<string, unknown> = {
    EndpointID: "e1",
    Gateway: "172.30.1.1",
    IPAddress: "172.30.1.50",
    MacAddress: "02:42:ac:1e:01:32",
  };
  const proxy = {
    ...assigned,
    NetworkID: "net-proxy",
    Aliases: ["panel", ID.slice(0, 12)],
    IPAMConfig: { IPv4Address: "172.30.1.50" },
    DriverOpts: { "com.docker.network.endpoint.sysctls": "x" },
  };
  const loge = { ...assigned, NetworkID: "net-loge", Aliases: ["loge-panel"], IPAMConfig: {}, DriverOpts: null };
  const PROXY = {
    Aliases: ["panel"],
    IPAMConfig: { IPv4Address: "172.30.1.50" },
    DriverOpts: { "com.docker.network.endpoint.sysctls": "x" },
  };

  it("keep aliases, fixed address and driver options, and nothing Docker assigned", () => {
    expect(endpointsOf(on("proxy", { loge, proxy }))).toEqual([
      { network: "proxy", config: PROXY },
      { network: "loge", config: { Aliases: ["loge-panel"] } },
    ]);
  });

  it("send nothing but the name to Docker's default network", () => {
    const bridge = { ...assigned, Aliases: ["x"], IPAMConfig: { IPv4Address: "172.17.0.9" }, DriverOpts: null };
    for (const mode of ["bridge", "default"])
      expect(endpointsOf(on(mode, { bridge, loge }))[0]).toEqual({ network: "bridge", config: {} });
    expect(endpointsOf(on("loge", { bridge, loge }))[1]).toEqual({ network: "bridge", config: {} });
  });

  it("have none of their own with host, none and another container's network", () => {
    for (const mode of ["host", "none", "container:abc"])
      expect(endpointsOf(on(mode, { [mode]: assigned }))).toEqual([]);
  });

  it("the create call names the first one, without touching the other host settings", () => {
    const old = on("proxy", { loge, proxy });
    const spec = likeSpec(old, {}, "x");
    expect(spec.NetworkingConfig).toEqual({ EndpointsConfig: { proxy: PROXY } });
    expect(spec.HostConfig).toBe(old.HostConfig);
    const plain = likeSpec(on("default", { bridge: assigned, loge }), {}, "x");
    expect(plain.NetworkingConfig).toBeUndefined();
    expect(plain.HostConfig).toMatchObject({ NetworkMode: "default" });
  });

  it("a network given by its id, or left since, does not come back as it was written", () => {
    expect(likeSpec(on("net-proxy", { loge, proxy }), {}, "x")).toMatchObject({
      HostConfig: { NetworkMode: "proxy", RestartPolicy: { Name: "unless-stopped" } },
      NetworkingConfig: { EndpointsConfig: { proxy: PROXY } },
    });
    for (const gone of ["bridge", "removed"])
      expect(likeSpec(on(gone, { proxy }), {}, "x").HostConfig).toMatchObject({ NetworkMode: "proxy" });
  });
});

describe("registry tags", () => {
  it("fetches an anonymous token when the registry asks for one and follows the pages", async () => {
    const seen: string[] = [];
    const srv = createServer((req, res) => {
      seen.push(req.url ?? "");
      const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      if (req.url?.startsWith("/token")) {
        res.end(JSON.stringify({ token: "t0k" }));
      } else if (req.headers.authorization !== "Bearer t0k") {
        res.writeHead(401, { "WWW-Authenticate": `Bearer realm="${base}/token",service="reg"` }).end();
      } else if (req.url?.includes("last=")) res.end(JSON.stringify({ name: "a/loge", tags: ["0.3.0"] }));
      else
        res
          .writeHead(200, { Link: '</v2/a/loge/tags/list?last=latest&n=1000>; rel="next"' })
          .end(JSON.stringify({ name: "a/loge", tags: ["0.1.0", "0.2.0", "latest"] }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const port = (srv.address() as AddressInfo).port;
      const tags = await listTags(parseRef(`127.0.0.1:${port}/a/loge:0.1.0`), true);
      expect(tags).toEqual(["0.1.0", "0.2.0", "latest", "0.3.0"]);
      expect(seen.find((u) => u.startsWith("/token"))).toContain("scope=repository%3Aa%2Floge%3Apull");
    } finally {
      srv.close();
    }
  });
});

describe("update plan", () => {
  it("offers a rollback only after a finished update of this version whose backup exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-update-"));
    const plan: Plan = {
      kind: "update",
      from: "0.0.1",
      to: versions.loge,
      fromImage: "r/loge:0.0.1",
      toImage: `r/loge:${versions.loge}`,
      container: "loge",
      backup: "0.0.1-x",
      status: "applying",
      log: ["a"],
      at: new Date().toISOString(),
    };
    writePlan(dir, plan);
    expect(readPlan(dir)?.status).toBe("applying");
    expect(rollbackTarget(dir)).toBeUndefined();
    finishPlan(dir, plan, "done");
    expect(rollbackTarget(dir)).toBeUndefined(); // no backup folder
    mkdirSync(join(dir, "update", "0.0.1-x", "data"), { recursive: true });
    writeFileSync(join(dir, "update", "0.0.1-x", "data", "loge.yaml"), "x");
    expect(rollbackTarget(dir)).toBeUndefined(); // nothing shows that it is complete
    writeFileSync(join(dir, "update", "0.0.1-x", "manifest.json"), "{}");
    expect(rollbackTarget(dir)).toMatchObject({ version: "0.0.1", image: "r/loge:0.0.1" });
    expect(history(dir)).toHaveLength(1);
    expect(history(dir)[0]).not.toHaveProperty("log");
    // a failed later attempt changed nothing: the last good update can still be rolled back
    finishPlan(dir, { ...plan, from: versions.loge, to: "99.0.0", backup: "gone" }, "failed");
    expect(rollbackTarget(dir)).toMatchObject({ version: "0.0.1", backup: "0.0.1-x" });
    finishPlan(dir, { ...plan, kind: "rollback" }, "done");
    expect(rollbackTarget(dir)).toBeUndefined();
    expect(history(dir)).toHaveLength(3);
  });

  it("survives a truncated history or plan, and writes them without leftovers", () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-update-"));
    const upd = join(dir, "update");
    mkdirSync(upd, { recursive: true });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    writeFileSync(join(upd, "history.json"), '[{"kind":"update","from":"0.1');
    expect(history(dir)).toEqual([]);
    expect(existsSync(join(upd, "history.json"))).toBe(false);
    expect(readdirSync(upd).filter((f) => f.startsWith("history.json.broken-"))).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/^update history unreadable, moved to history\.json\.broken-/),
    );

    const plan: Plan = {
      kind: "update",
      from: "0.0.1",
      to: versions.loge,
      fromImage: "r/loge:0.0.1",
      toImage: `r/loge:${versions.loge}`,
      container: "loge",
      backup: "0.0.1-x",
      status: "applying",
      log: [],
      at: new Date().toISOString(),
    };
    finishPlan(dir, plan, "done");
    expect(JSON.parse(readFileSync(join(upd, "history.json"), "utf8"))).toHaveLength(1);
    expect(history(dir)[0]).toMatchObject({ status: "done", to: versions.loge });
    expect(readdirSync(upd).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    writeFileSync(join(upd, "plan.json"), '{"kind":"upd');
    expect(readPlan(dir)).toBeUndefined();
    expect(readdirSync(upd).filter((f) => f.startsWith("plan.json.broken-"))).toHaveLength(1);
    expect(readPlan(dir)).toBeUndefined(); // the file is gone now: no second log line, no throw
    log.mockRestore();
  });
});

const GiB = 2 ** 30;

/** /system/df of a host with Jellyfin and Radarr; sizes per volume. */
function fakeDf(sizes: Record<string, number>, fail = false): Pick<Docker, "call"> {
  const ctr = (svc: string, vols: string[]) => ({
    Image: versions.images[svc] ?? `x/${svc}:1`,
    Labels: { "loge.managed": "true", "loge.service": svc },
    Mounts: [...vols.map((Name) => ({ Type: "volume", Name })), { Type: "bind" }],
  });
  return {
    call: (async (_m: string, path: string) => {
      if (fail || path !== "/system/df") throw new Error("docker says no");
      return {
        Volumes: Object.entries(sizes).map(([Name, Size]) => ({ Name, UsageData: { Size } })),
        Containers: [
          ctr("jellyfin", ["loge-jellyfin-config", "loge-jellyfin-cache", "loge-nas-media"]),
          ctr("radarr", ["loge-radarr-config"]),
          ctr("sonarr", ["loge-sonarr-config"]),
        ],
      };
    }) as Docker["call"],
  };
}

describe("room for the update's copies", () => {
  const dataDir = () => {
    const d = mkdtempSync(join(tmpdir(), "loge-space-"));
    writeFileSync(join(d, "panel.db"), Buffer.alloc(1000));
    mkdirSync(join(d, "update", "old"), { recursive: true });
    writeFileSync(join(d, "update", "old", "big"), Buffer.alloc(5000)); // not copied, not counted
    return d;
  };
  const sizes = {
    "loge-jellyfin-config": 6 * GiB,
    "loge-jellyfin-cache": 40 * GiB,
    "loge-nas-media": 900 * GiB,
    "loge-radarr-config": 1.4 * GiB,
    "loge-sonarr-config": 50 * GiB,
  };
  const changes = [{ what: "jellyfin" }, { what: "radarr" }, { what: "Jellyfin plugin X" }];

  it("refuses with a sentence when the copies do not fit", async () => {
    const d = dataDir();
    await expect(updateSpaceCheck(fakeDf(sizes), d, changes, () => 3.1 * GiB)).rejects.toThrow(
      `The update copies 7.4 GB (settings and the volumes of jellyfin, radarr) to ${join(d, "update")} first, but only 3.1 GB are free there. Free some space and try again.`,
    );
    // 7.4 GB needed + 1 GiB spare
    await expect(updateSpaceCheck(fakeDf(sizes), d, changes, () => 8 * GiB)).rejects.toThrow(/only 8\.0 GB/);
  });

  it("passes when there is room; counts only the services the release changes, without caches and NAS", async () => {
    const d = dataDir();
    await expect(updateSpaceCheck(fakeDf(sizes), d, changes, () => 8.5 * GiB)).resolves.toBeUndefined();
    // only the settings when no service image changes
    await expect(updateSpaceCheck(fakeDf(sizes), d, [], () => 1.01 * GiB)).resolves.toBeUndefined();
    await expect(updateSpaceCheck(fakeDf(sizes), d, [], () => 0.5 * GiB)).rejects.toThrow("(settings) to");
  });

  it("counts the data of a changed service whose container is missing", async () => {
    const d = dataDir();
    const Volumes = [
      { Name: "loge-radarr-config", Labels: { "loge.service": "radarr" }, UsageData: { Size: 5 * GiB } },
      { Name: "loge-sonarr-config", Labels: { "loge.service": "sonarr" }, UsageData: { Size: 50 * GiB } },
    ];
    const docker = { call: async () => ({ Volumes, Containers: [] }) } as unknown as Docker;
    await expect(updateSpaceCheck(docker, d, changes, () => 5 * GiB)).rejects.toThrow(
      "5.0 GB (settings and the volumes",
    );
    await expect(updateSpaceCheck(docker, d, changes, () => 6.5 * GiB)).resolves.toBeUndefined();
  });

  it("does not block the update when the sizes cannot be read", async () => {
    const d = dataDir();
    const log = vi.fn();
    await expect(updateSpaceCheck(fakeDf(sizes, true), d, changes, () => 0, log)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("docker says no"));
    log.mockClear();
    const unknown = { ...sizes, "loge-radarr-config": -1 };
    await expect(updateSpaceCheck(fakeDf(unknown), d, changes, () => 0, log)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("loge-radarr-config"));
    await expect(updateSpaceCheck(fakeDf(sizes), d, changes, () => undefined, log)).resolves.toBeUndefined();
  });

  it("copies Jellyfin's config volume but not its cache", async () => {
    expect(copiedVolumes(["loge-jellyfin-config", "loge-jellyfin-cache", "loge-nas-media", "other"])).toEqual([
      "loge-jellyfin-config",
    ]);
    const d = dataDir();
    const binds: string[][] = [];
    const docker = {
      stop: vi.fn(async () => {}),
      runOnce: vi.fn(async (_img: string, cmd: string[], b: string[]) => {
        binds.push(b);
        writeFileSync(join(d, /\/b\/(\S+)/.exec(cmd[2] ?? "")?.[1] ?? ""), "tar");
        return { code: 0, output: "" };
      }),
      call: vi.fn(async () => ({})),
      hasImage: vi.fn(async () => true),
    } as unknown as Docker;
    const svc = {
      id: "jellyfin",
      plugin: "core",
      spec: { image: "j:1", mounts: ["loge-jellyfin-config:/config", "loge-jellyfin-cache:/cache", "/m:/media"] },
    };
    await backupData(d, join(d, "update", "b1"));
    await snapshotter(docker, "loge-data", d, "b1", () => {})(svc, "cid");
    expect(binds.map((b) => b[0])).toEqual(["loge-jellyfin-config:/v:ro"]);
  });
});

describe("the update's files and a full disk", () => {
  it("writes the plan and the history like the other state: for root only, no temp file left (#60)", () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-plan-"));
    const plan = { kind: "update", from: "1", to: "2", status: "swapping", log: [], at: "now" } as unknown as Plan;
    writePlan(dir, plan);
    finishPlan(dir, plan, "done");
    expect(readdirSync(join(dir, "update")).sort()).toEqual(["history.json", "plan.json"]);
    for (const f of ["plan.json", "history.json"]) expect(statSync(join(dir, "update", f)).mode & 0o777, f).toBe(0o600);
  });

  it("a release check still answers when state.json cannot be read or written (#57)", async () => {
    const boom = () => {
      throw new Error("ENOSPC");
    };
    const docker = { inspect: async () => undefined } as unknown as Docker;
    const r = await checkReleases(docker, "/nowhere", { get: boom, set: boom } as unknown as Store);
    expect(r.error).toBe("ENOSPC");
  });
});
