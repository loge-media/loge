import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AdoptDocker,
  adoptReport,
  formatReport,
  type Inspect,
  imageRepo,
  kindOf,
  mapPath,
  parseArrConfig,
  peer,
  resolveAdopted,
  routeOf,
  suggest,
} from "../src/adopt.ts";
import { downloadsAdopted, parseConfig } from "../src/config.ts";
import { Secrets } from "../src/ctx.ts";
import { jobs, services, steps } from "../src/plugins/index.ts";
import { Store } from "../src/secrets.ts";
import { picksIndexers } from "../web/src/lib/steps.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "loge-adopt-"));
const base = {
  version: 1,
  storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
  admin: { passwordFile: "/x" },
  mode: "hybrid",
  plugins: ["core", "requests", "downloads", "streaming", "subtitles", "favourites"],
};

describe("what a container is, by its image", () => {
  it("knows linuxserver, hotio and official images under any registry, tag or digest", () => {
    expect(imageRepo("lscr.io/linuxserver/radarr:6.4.4")).toBe("linuxserver/radarr");
    expect(imageRepo("docker.io/library/nginx:1")).toBe("nginx");
    expect(imageRepo("localhost:5000/hotio/sonarr:release@sha256:abc")).toBe("hotio/sonarr");
    expect(kindOf("lscr.io/linuxserver/radarr:6.4.4")).toBe("radarr");
    expect(kindOf("ghcr.io/hotio/sonarr:release")).toBe("sonarr");
    expect(kindOf("jellyfin/jellyfin:10.11.0")).toBe("jellyfin");
    expect(kindOf("ghcr.io/jellyfin/jellyfin@sha256:0123")).toBe("jellyfin");
    expect(kindOf("linuxserver/prowlarr")).toBe("prowlarr");
    expect(kindOf("ghcr.io/fallenbagel/jellyseerr:2")).toBe("seerr");
    expect(kindOf("qbittorrentofficial/qbittorrent-nox:5")).toBe("qbittorrent");
    // a name is not an image: "radarr" alone could be anything
    expect(kindOf("my/radarr-exporter")).toBeUndefined();
    expect(kindOf("nginx")).toBeUndefined();
  });

  it("reads port, URL base and API key from an *arr config.xml", () => {
    const xml = "<Config><Port>7979</Port><UrlBase>/films/</UrlBase><ApiKey>abc123</ApiKey></Config>";
    expect(parseArrConfig(xml)).toEqual({ port: 7979, urlBase: "/films", key: "abc123" });
    expect(parseArrConfig("<Config><UrlBase></UrlBase></Config>")).toEqual({
      port: undefined,
      urlBase: undefined,
      key: undefined,
    });
  });
});

const inspect = (o: Partial<Inspect> & { name: string; image: string }): Inspect => ({
  Id: `${o.name}-id`,
  Name: `/${o.name}`,
  Config: { Image: o.image, Env: [], Labels: {} },
  State: { Running: true, Status: "running", StartedAt: "2026-11-14T10:00:00Z" },
  HostConfig: { NetworkMode: "homelab" },
  Mounts: [],
  NetworkSettings: { Networks: { homelab: { IPAddress: "172.30.0.5" } }, Ports: {} },
  ...o,
});

describe("how Loge reaches a container", () => {
  it("joins a bridge network, or uses a published port; never loopback-only ports", () => {
    const r = routeOf(
      inspect({
        name: "films",
        image: "linuxserver/radarr",
        NetworkSettings: { Ports: { "7878/tcp": [{ HostIp: "127.0.0.1", HostPort: "7878" }] } },
      }),
      7878,
    );
    expect(r).toMatchObject({ canConnect: true, hostPort: undefined, onLoge: undefined });
    const pub = routeOf(
      inspect({
        name: "films",
        image: "linuxserver/radarr",
        NetworkSettings: { Ports: { "7878/tcp": [{ HostIp: "0.0.0.0", HostPort: "17878" }] } },
      }),
      7878,
    );
    expect(pub.hostPort).toBe(17878);
    const host = routeOf(
      inspect({ name: "jf", image: "jellyfin/jellyfin", HostConfig: { NetworkMode: "host" } }),
      8096,
    );
    expect(host).toMatchObject({ canConnect: false, hostPort: 8096, hostNetwork: true });
    const vpn = routeOf(
      inspect({ name: "q", image: "linuxserver/sonarr", HostConfig: { NetworkMode: "container:gluetun" } }),
      8989,
    );
    expect(vpn).toMatchObject({ canConnect: false, hostPort: undefined });
    const on = routeOf(
      inspect({
        name: "tv",
        image: "linuxserver/sonarr",
        NetworkSettings: { Networks: { loge: { Aliases: ["sonarr"] } } },
      }),
      8989,
    );
    expect(on.onLoge).toBe("sonarr");
  });

  it("maps Loge's paths into the other container through the same host folder or volume", () => {
    const mounts = ["/srv/media:/media"];
    const theirs = [
      { Type: "bind", Source: "/srv", Destination: "/data" },
      { Type: "bind", Source: "/srv/media", Destination: "/library" },
    ];
    // the longest matching source wins
    expect(mapPath(mounts, theirs, "/media/Movies")).toBe("/library/Movies");
    expect(mapPath(mounts, [{ Type: "bind", Source: "/srv", Destination: "/data" }], "/media/TV")).toBe(
      "/data/media/TV",
    );
    expect(mapPath(mounts, [{ Type: "bind", Source: "/srv/other", Destination: "/x" }], "/media/TV")).toBeUndefined();
    expect(
      mapPath(
        ["loge-nas-media-1:/media"],
        [{ Type: "volume", Name: "loge-nas-media-1", Source: "", Destination: "/m" }],
        "/media/Movies",
      ),
    ).toBe("/m/Movies");
  });
});

describe("loge.yaml adopt:", () => {
  it("adopts Jellyfin alone, or the download side together with it, never half of it", () => {
    expect(parseConfig({ ...base, adopt: { jellyfin: { container: "jf" } } }).adopt.jellyfin).toEqual({
      container: "jf",
      connect: true,
    });
    expect(() => parseConfig({ ...base, adopt: { radarr: { container: "films" } } })).toThrow(
      /only be adopted together with your Jellyfin/,
    );
    expect(() =>
      parseConfig({ ...base, adopt: { jellyfin: { container: "jf" }, radarr: { container: "films" } } }),
    ).toThrow(/adopt your sonarr too/);
    expect(() =>
      parseConfig({
        ...base,
        mode: "streaming",
        plugins: ["core", "streaming"],
        adopt: { jellyfin: { container: "jf" }, prowlarr: { container: "p" } },
      }),
    ).toThrow(/only be adopted with downloads/);
    expect(() =>
      parseConfig({
        ...base,
        adopt: { jellyfin: { container: "same" }, sonarr: { container: "same" }, radarr: { container: "r" } },
      }),
    ).toThrow(/named for two services/);
    expect(() => parseConfig({ ...base, adopt: { jellyfin: { container: "bad name" } } })).toThrow();
  });

  const full = parseConfig({
    ...base,
    adopt: { jellyfin: { container: "jf" }, sonarr: { container: "tv" }, radarr: { container: "films" } },
  });

  it("Sources waits for the indexer catalog only where the panel serves one (found clicking through, 2026-11-15)", () => {
    // With the user's own Sonarr/Radarr the catalog answers 409; Sources waited for it forever and "Check key" stayed
    // disabled, so streaming could not be set up next to an adopted stack.
    const catalog409 = (c: typeof full) => downloadsAdopted(c) && !c.adopt.prowlarr;
    const withProwlarr = parseConfig({
      ...base,
      adopt: { ...full.adopt, prowlarr: { container: "idx" } },
    });
    const jfOnly = parseConfig({ ...base, adopt: { jellyfin: { container: "jf" } } });
    const noDownloads = parseConfig({ ...base, mode: "streaming", plugins: ["core", "streaming"] });
    for (const c of [full, withProwlarr, jfOnly, parseConfig(base), noDownloads]) {
      const served = c.plugins.includes("downloads") && !catalog409(c);
      expect(picksIndexers(c)).toBe(served);
    }
    expect(picksIndexers(full)).toBe(false);
    expect(picksIndexers(withProwlarr)).toBe(true);
    expect(picksIndexers(jfOnly)).toBe(true);
  });
  const ids = (c: typeof full) => services(c, new Secrets(new Store(tmp()), c)).map((s) => s.id);

  it("creates none of the adopted services, and none of the download side when that is the user's", () => {
    expect(ids(full)).toEqual(["aiostreams", "seerr", "caddy"]); // Caddy fronts Loge's Seerr (UX4)
    expect(ids(full)).not.toContain("jellyfin");
    const jfOnly = parseConfig({ ...base, adopt: { jellyfin: { container: "jf" } } });
    expect(ids(jfOnly)).not.toContain("jellyfin");
    expect(ids(jfOnly)).toEqual(expect.arrayContaining(["prowlarr", "sonarr", "radarr", "bazarr", "seerr"]));
  });

  it("runs only Loge's own additions on adopted services", () => {
    const on = (c: typeof full, svc: string) =>
      steps(c)
        .filter((s) => s.service === svc)
        .map((s) => s.step);
    expect(on(full, "jellyfin")).toEqual([
      "api key",
      "user for Loge",
      // only for the account Loge added itself
      "subtitle mode",
      "audio language",
      "plugin updates off",
      "libraries",
      "gelato plugin",
      "gelato config",
    ]);
    expect(on(full, "radarr")).toEqual([]);
    expect(on(full, "sonarr")).toEqual([]);
    expect(jobs(full).map((j) => j.id)).not.toContain("first-imports");
    expect(jobs(full).map((j) => j.id)).not.toContain("download-health");
    expect(jobs(full).map((j) => j.id)).toContain("favourites");
    const noStream = parseConfig({
      ...base,
      mode: "download",
      plugins: ["core", "downloads"],
      adopt: { jellyfin: { container: "jf" } },
    });
    // no Gelato: Jellyfin's plugin update task stays as the user set it; no Seerr: no user for it
    expect(on(noStream, "jellyfin")).toEqual(["api key", "libraries"]);
    // Loge's own Jellyfin keeps its whole setup
    expect(on(parseConfig(base), "jellyfin")).toContain("startup wizard");
  });
});

// ------------------------------------------------------------------ against a fake Docker and a fake Radarr

/** A Radarr that wants its key, on a random port of this machine. */
let radarr: Server;
let radarrPort = 0;
beforeAll(async () => {
  radarr = createServer((req, res) => {
    const ok = req.headers["x-api-key"] === "theirkey";
    if (req.url === "/ping") return res.end("pong");
    res.statusCode = ok ? 200 : 401;
    res.end(ok ? "{}" : "");
  });
  await new Promise<void>((r) => radarr.listen(0, "127.0.0.1", r));
  radarrPort = (radarr.address() as AddressInfo).port;
});
afterAll(() => radarr.close());

function fakeDocker(containers: Inspect[], files: Record<string, string>) {
  const calls: string[] = [];
  const docker: AdoptDocker = {
    listContainers: async (label?: string) =>
      containers
        .filter((c) => !label || c.Config.Labels?.["loge.managed"] === "true")
        .map((c) => ({
          Id: c.Id,
          Names: [c.Name],
          Image: c.Config.Image,
          State: c.State.Status,
          Labels: c.Config.Labels ?? {},
        })),
    raw: async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      const name = decodeURIComponent(/\/containers\/([^/]+)\/json/.exec(path)?.[1] ?? "");
      const c = containers.find((x) => x.Name === `/${name}` || x.Id === name);
      return c ? { status: 200, body: Buffer.from(JSON.stringify(c)) } : { status: 404, body: Buffer.from("") };
    },
    call: (async (method: string, path: string, body?: unknown) => {
      calls.push(`${method} ${path}`);
      if (path === "/networks/loge") return { IPAM: { Config: [{ Gateway: "127.0.0.1" }] } };
      if (path === "/networks/loge/connect") {
        const b = body as { Container: string; EndpointConfig: { Aliases: string[] } };
        const c = containers.find((x) => x.Id === b.Container);
        if (c?.NetworkSettings)
          c.NetworkSettings.Networks = { ...c.NetworkSettings.Networks, loge: { Aliases: b.EndpointConfig.Aliases } };
      }
      return undefined;
    }) as AdoptDocker["call"],
    readFile: async (id: string, path: string) => {
      const f = files[`${id}:${path}`];
      return f === undefined ? null : Buffer.from(f);
    },
  };
  return { docker, calls };
}

describe("adopting during a run", () => {
  const films = () =>
    inspect({
      name: "films",
      image: "lscr.io/linuxserver/radarr:6.4.4",
      NetworkSettings: {
        Networks: { homelab: { IPAddress: "172.30.0.5" } },
        Ports: { "7878/tcp": [{ HostIp: "0.0.0.0", HostPort: String(radarrPort) }] },
      },
    });
  const cfg = (connect: boolean) =>
    parseConfig({
      ...base,
      content: ["movies"],
      plugins: ["core", "downloads", "requests"],
      mode: "download",
      adopt: { jellyfin: { container: "jf" }, radarr: { container: "films", connect } },
    });

  it("reads the key from config.xml, reaches it through its host port and only reads from Docker", async () => {
    const c = films();
    const { docker, calls } = fakeDocker([c], {
      "films-id:/config/config.xml": "<Config><ApiKey>theirkey</ApiKey></Config>",
    });
    const store = new Store(tmp());
    const config = { ...cfg(false), adopt: { radarr: { container: "films", connect: false } } } as ReturnType<
      typeof cfg
    >;
    const ctx = { config, store, secrets: new Secrets(store, config), docker, log: () => {} };
    const first = await resolveAdopted(ctx, false);
    expect(first.results).toEqual([expect.objectContaining({ service: "radarr", step: "adopt", status: "done" })]);
    expect(first.results[0]?.detail).toContain("API key from its config.xml");
    expect(store.secret("radarr.apikey")).toBe("theirkey");
    // Loge's containers reach it through the gateway and the published port
    expect(peer({ config, store }, "radarr", 7878)).toEqual({ host: "127.0.0.1", port: radarrPort, urlBase: "" });
    expect(calls.filter((x) => !x.startsWith("GET "))).toEqual([]);

    const second = await resolveAdopted(ctx, false);
    expect(second.results[0]?.status).toBe("ok");
  });

  it("connects it to the loge network once when allowed, and says what is wrong otherwise", async () => {
    const c = films();
    const { docker, calls } = fakeDocker([c], {
      "films-id:/config/config.xml": "<Config><ApiKey>theirkey</ApiKey></Config>",
    });
    const store = new Store(tmp());
    const config = { ...cfg(true), adopt: { radarr: { container: "films", connect: true } } } as ReturnType<typeof cfg>;
    const ctx = { config, store, secrets: new Secrets(store, config), docker, log: () => {} };
    // the controller runs on the host here: it reaches the container by its host port either way
    const r = await resolveAdopted(ctx, false);
    expect(r.results[0]).toMatchObject({ status: "done" });
    expect(r.results[0]?.detail).toContain("connected to the loge network");
    expect(calls).toContain("POST /networks/loge/connect");
    expect(peer({ config, store }, "radarr", 7878)).toEqual({ host: "radarr", port: 7878, urlBase: "" });
    const again = await resolveAdopted(ctx, false);
    expect(again.results[0]).toMatchObject({ status: "ok" });
    expect(calls.filter((x) => x === "POST /networks/loge/connect")).toHaveLength(1);

    const missing = { ...config, adopt: { radarr: { container: "gone", connect: true } } } as typeof config;
    const m = await resolveAdopted({ ...ctx, config: missing }, false);
    expect(m.results[0]).toMatchObject({ status: "failed" });
    expect(m.results[0]?.detail).toContain("there is no container gone");

    c.State = { Running: false, Status: "exited" };
    const stopped = await resolveAdopted(ctx, false);
    expect(stopped.results[0]?.detail).toContain("start it yourself");

    const wrongKey = fakeDocker([films()], { "films-id:/config/config.xml": "<Config><ApiKey>nope</ApiKey></Config>" });
    const store2 = new Store(tmp());
    const w = await resolveAdopted(
      { ...ctx, docker: wrongKey.docker, store: store2, secrets: new Secrets(store2, config) },
      false,
    );
    expect(w.results[0]?.detail).toContain("does not accept the API key");
  });

  it("reports what it finds without changing anything", async () => {
    const managed = inspect({
      name: "loge-seerr",
      image: "ghcr.io/seerr-team/seerr:v3",
      Config: { Image: "ghcr.io/seerr-team/seerr:v3", Labels: { "loge.managed": "true", "loge.service": "seerr" } },
    });
    const jf = inspect({
      name: "jf",
      image: "jellyfin/jellyfin:10.11",
      Mounts: [{ Type: "bind", Source: "/srv/media", Destination: "/data/media" }],
    });
    const tv = inspect({ name: "tv", image: "ghcr.io/hotio/sonarr:release" });
    const qb = inspect({ name: "torrents", image: "lscr.io/linuxserver/qbittorrent:5" });
    const other = inspect({ name: "web", image: "nginx:1" });
    const { docker, calls } = fakeDocker([managed, jf, tv, films(), qb, other], {
      "films-id:/config/config.xml": "<Config><ApiKey>theirkey</ApiKey></Config>",
      "tv-id:/config/config.xml": "<Config><ApiKey>tvkey</ApiKey></Config>",
    });
    const config = parseConfig({ ...base, plugins: ["core", "downloads", "requests", "streaming"] });
    const r = await adoptReport(docker, config, new Store(tmp(), { readOnly: true }), services);
    expect(r.found.map((f) => `${f.name}:${f.kind}`)).toEqual([
      "jf:jellyfin",
      "torrents:qbittorrent",
      "films:radarr",
      "tv:sonarr",
    ]);
    expect(r.suggested).toEqual({
      jellyfin: { container: "jf", connect: true },
      sonarr: { container: "tv", connect: true },
      radarr: { container: "films", connect: true },
    });
    expect(r.found.find((f) => f.name === "jf")?.key).toMatchObject({ ok: false });
    expect(r.found.find((f) => f.name === "films")?.key).toEqual({
      ok: true,
      detail: "readable (from its config.xml)",
    });
    expect(r.add.map((a) => a.id)).toEqual(["aiostreams", "seerr", "caddy"]);
    expect(r.changes.join("\n")).toContain("connect jf to the loge network");
    expect(r.problems.join("\n")).toContain("API key not readable");
    expect(calls.every((x) => x.startsWith("GET "))).toBe(true);
    expect(formatReport(r)).toContain("Nothing was changed");

    // only Jellyfin: Loge's own downloads land in a folder the user's Jellyfin mounts
    const jfOnly = await adoptReport(docker, config, new Store(tmp(), { readOnly: true }), services, {
      jellyfin: { container: "jf", connect: true },
    });
    expect(jfOnly.changes.join("\n")).toContain("add the libraries /data/media/Movies and /data/media/TV");
    expect(jfOnly.problems.join("\n")).toContain("torrents (qBittorrent) stays as it is");
  });

  it("suggests the download side only as a whole and only with Jellyfin", () => {
    const f = (name: string, kind: "jellyfin" | "radarr" | "sonarr") =>
      ({ name, kind, state: "running" }) as Parameters<typeof suggest>[0][number];
    const c = parseConfig(base);
    expect(suggest([f("films", "radarr")], c)).toEqual({});
    expect(suggest([f("jf", "jellyfin"), f("films", "radarr")], c)).toEqual({
      jellyfin: { container: "jf", connect: true },
    });
  });
});
