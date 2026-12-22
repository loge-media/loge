// UX5.1: adopting the user's own Bazarr and requests app (Seerr, Jellyseerr). The mix rules, what Loge still creates and
// runs, the keys from their own files, and the one wiring step each against a fake Seerr, Bazarr, Radarr and Jellyfin.
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AdoptDocker,
  adoptReport,
  type Endpoint,
  formatReport,
  type Inspect,
  kindOf,
  parseBazarrConfig,
  peerFrom,
  resolveAdopted,
  suggest,
} from "../src/adopt.ts";
import { type Config, parseConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import { pluginHosts, services, steps } from "../src/plugins/index.ts";
import { Store } from "../src/secrets.ts";
import * as bazarr from "../src/wire/bazarr.ts";
import * as seerr from "../src/wire/seerr.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "loge-ux51-"));
const base = {
  version: 1,
  storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
  admin: { passwordFile: "/x" },
  mode: "download",
  plugins: ["core", "downloads", "requests", "subtitles"],
};
const J = { jellyfin: { container: "jf" } };
const ARR = { sonarr: { container: "tv" }, radarr: { container: "films" } };

describe("which mixes with an adopted Seerr or Bazarr work", () => {
  it("knows the images, and that Overseerr is not Jellyseerr", () => {
    expect(kindOf("lscr.io/linuxserver/bazarr:1.6.2")).toBe("bazarr");
    expect(kindOf("ghcr.io/hotio/bazarr:release")).toBe("bazarr");
    expect(kindOf("ghcr.io/seerr-team/seerr:v3.5.0")).toBe("seerr");
    expect(kindOf("fallenbagel/jellyseerr:2.7")).toBe("seerr");
    expect(kindOf("sct/overseerr")).toBe("seerr");
  });

  it("adopts Seerr only together with the Jellyfin it belongs to", () => {
    expect(() => parseConfig({ ...base, adopt: { seerr: { container: "wishes" } } })).toThrow(
      /only be adopted together with your Jellyfin/,
    );
    // an adopted Seerr next to Loge's own Sonarr and Radarr is fine
    const c = parseConfig({ ...base, adopt: { ...J, seerr: { container: "wishes" } } });
    expect(c.adopt.seerr).toEqual({ container: "wishes", connect: true });
    // and without downloads at all (streaming only)
    parseConfig({
      ...base,
      mode: "streaming",
      plugins: ["core", "streaming", "requests"],
      adopt: { ...J, seerr: { container: "wishes" } },
    });
    expect(() =>
      parseConfig({ ...base, plugins: ["core", "downloads"], adopt: { ...J, seerr: { container: "wishes" } } }),
    ).toThrow(/only be adopted with Requests switched on/);
  });

  it("adopts Bazarr only together with the Sonarr and Radarr it is connected to", () => {
    expect(() => parseConfig({ ...base, adopt: { ...J, bazarr: { container: "subs" } } })).toThrow(
      /only be adopted together with your Sonarr and Radarr/,
    );
    expect(() => parseConfig({ ...base, adopt: { bazarr: { container: "subs" } } })).toThrow(
      /only be adopted together with your Sonarr and Radarr/,
    );
    parseConfig({ ...base, adopt: { ...J, ...ARR, bazarr: { container: "subs" } } });
    expect(() =>
      parseConfig({
        ...base,
        plugins: ["core", "downloads"],
        adopt: { ...J, ...ARR, bazarr: { container: "subs" } },
      }),
    ).toThrow(/only be adopted with Subtitles switched on/);
    expect(() => parseConfig({ ...base, adopt: { ...J, ...ARR, bazarr: { container: "tv" } } })).toThrow(
      /named for two services/,
    );
  });

  const all = parseConfig({
    ...base,
    adopt: { ...J, ...ARR, bazarr: { container: "subs" }, seerr: { container: "wishes" } },
  });
  const ids = (c: Config) => services(c, new Secrets(new Store(tmp()), c)).map((s) => s.id);
  const on = (c: Config, svc: string) =>
    steps(c)
      .filter((s) => s.service === svc)
      .map((s) => s.step);

  it("creates no container for an adopted Seerr or Bazarr, and no Caddy with nothing to serve", () => {
    expect(ids(all)).toEqual([]);
    // only Seerr and Jellyfin are the user's: Loge's own download side and its own Bazarr behind its Caddy
    const mixed = parseConfig({ ...base, adopt: { ...J, seerr: { container: "wishes" } } });
    expect(ids(mixed)).toEqual(expect.arrayContaining(["prowlarr", "sonarr", "radarr", "bazarr", "caddy"]));
    expect(ids(mixed)).not.toContain("seerr");
    // the user's download side without their Bazarr: Loge still adds none of its own
    const noSubs = parseConfig({ ...base, adopt: { ...J, ...ARR } });
    expect(ids(noSubs)).toEqual(["seerr", "caddy"]);
  });

  it("runs one step on each, and adds no Jellyfin user for a Seerr that has its owner", () => {
    expect(on(all, "seerr")).toEqual(["servers"]);
    expect(on(all, "bazarr")).toEqual(["connection"]);
    expect(on(all, "jellyfin")).toEqual(["api key", "libraries"]);
    const ownSeerr = parseConfig({ ...base, adopt: { ...J, ...ARR } });
    expect(on(ownSeerr, "jellyfin")).toContain("user for Loge");
    expect(on(ownSeerr, "seerr")).toEqual(["owner + libraries + servers"]);
    expect(on(parseConfig(base), "bazarr")).toEqual(["radarr + sonarr + languages"]);
  });

  it("publishes no name of Loge's for an adopted Seerr", () => {
    const access = { mode: "domain", domain: "example.org" };
    const own = parseConfig({ ...base, access, adopt: J });
    expect(pluginHosts(own).map((h) => h.service)).toEqual(["jellyfin", "seerr"]);
    const theirs = parseConfig({ ...base, access, adopt: { ...J, seerr: { container: "wishes" } } });
    expect(pluginHosts(theirs).map((h) => h.service)).toEqual(["jellyfin"]);
  });

  it("suggests them only where the rules allow it", () => {
    const f = (name: string, kind: Parameters<typeof suggest>[0][number]["kind"], blocked?: string) =>
      ({ name, kind, state: "running", ...(blocked ? { blocked } : {}) }) as Parameters<typeof suggest>[0][number];
    const c = parseConfig(base);
    const found = [f("jf", "jellyfin"), f("tv", "sonarr"), f("films", "radarr"), f("subs", "bazarr"), f("w", "seerr")];
    expect(Object.keys(suggest(found, c))).toEqual(["jellyfin", "sonarr", "radarr", "bazarr", "seerr"]);
    // no Jellyfin of the user's: nothing else either
    expect(suggest(found.slice(1), c)).toEqual({});
    // only half the download side: Bazarr stays out with it, Seerr goes with Jellyfin
    expect(
      Object.keys(suggest([f("jf", "jellyfin"), f("films", "radarr"), f("subs", "bazarr"), f("w", "seerr")], c)),
    ).toEqual(["jellyfin", "seerr"]);
    expect(Object.keys(suggest([f("jf", "jellyfin"), f("o", "seerr", "Plex only")], c))).toEqual(["jellyfin"]);
    const noRequests = parseConfig({ ...base, plugins: ["core", "downloads"] });
    expect(Object.keys(suggest(found, noRequests))).toEqual(["jellyfin", "sonarr", "radarr"]);
  });

  it("reads Bazarr's port, URL base and API key from its config.yaml", () => {
    expect(parseBazarrConfig("general:\n  port: 6868\n  base_url: /subs/\nauth:\n  apikey: abc\n")).toEqual({
      port: 6868,
      urlBase: "/subs",
      key: "abc",
    });
    expect(parseBazarrConfig("general:\n  base_url: ''\n")).toEqual({
      port: undefined,
      urlBase: undefined,
      key: undefined,
    });
    expect(parseBazarrConfig("")).toEqual({ port: undefined, urlBase: undefined, key: undefined });
  });
});

// ------------------------------------------------------------------ one fake host: Seerr, Bazarr, Radarr, Sonarr, Jellyfin

interface Server0 {
  id: number;
  name: string;
  hostname: string;
  port: number;
  apiKey: string;
  activeProfileId: number;
  activeDirectory: string;
  is4k: boolean;
  isDefault: boolean;
}

/** What the fakes hold; each test starts from `fresh()`. */
const fresh = () => ({
  seerr: {
    key: "seerrkey",
    public: { initialized: true, mediaServerType: 2 } as { initialized: boolean; mediaServerType?: number },
    jellyfin: { serverId: "jf-1", ip: "media-box", port: 8096 },
    radarr: [] as Server0[],
    sonarr: [] as Server0[],
  },
  bazarr: {
    key: "bazarrkey",
    settings: {
      general: { use_sonarr: false, use_radarr: false },
      sonarr: { ip: "127.0.0.1", port: 8989, base_url: "/", apikey: "" },
      radarr: { ip: "127.0.0.1", port: 7878, base_url: "/", apikey: "" },
      auth: { type: null, apikey: "bazarrkey" },
    } as Record<string, Record<string, unknown>>,
    profiles: [] as unknown[],
  },
  writes: [] as string[],
});
let state = fresh();
let host: Server;
let port = 0;

beforeAll(async () => {
  host = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://x");
      const [, svc = "", ...rest] = url.pathname.split("/");
      const path = `/${rest.join("/")}`;
      const send = (status: number, data?: unknown) => {
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json");
        res.end(data === undefined ? "" : JSON.stringify(data));
      };
      const method = req.method ?? "GET";
      if (method !== "GET") state.writes.push(`${method} /${svc}${path}`);

      if (svc === "seerr") {
        const s = state.seerr;
        if (path === "/api/v1/settings/public") return send(200, s.public);
        if (path === "/api/v1/status") return send(200, { version: "3.5.0" });
        if (req.headers["x-api-key"] !== s.key) return send(403, { message: "no" });
        if (path === "/api/v1/settings/main") return send(200, { apiKey: s.key });
        if (path === "/api/v1/settings/jellyfin") return send(200, s.jellyfin);
        const m = /^\/api\/v1\/settings\/(radarr|sonarr)(?:\/(\d+))?$/.exec(path);
        if (m) {
          const list = s[m[1] as "radarr" | "sonarr"];
          if (method === "GET") return send(200, list);
          if (method === "DELETE") {
            list.splice(
              list.findIndex((x) => x.id === Number(m[2])),
              1,
            );
            return send(200, {});
          }
          const b = JSON.parse(body) as Server0;
          // as Seerr does: a new default takes the default away from the others
          if (b.isDefault) for (const x of list) x.isDefault = false;
          if (method === "POST") list.push({ ...b, id: list.length ? Math.max(...list.map((x) => x.id)) + 1 : 0 });
          else list[list.findIndex((x) => x.id === Number(m[2]))] = { ...b, id: Number(m[2]) };
          return send(200, b);
        }
      }
      if (svc === "bazarr") {
        const b = state.bazarr;
        if (path === "/api/system/ping") return send(200, { status: "OK" });
        if (req.headers["x-api-key"] !== b.key) return send(401);
        if (path === "/api/system/status") return send(200, {});
        if (path === "/api/system/languages/profiles") return send(200, b.profiles);
        if (path === "/api/system/settings" && method === "GET") return send(200, b.settings);
        if (path === "/api/system/settings") {
          for (const [k, v] of new URLSearchParams(body)) {
            const [, sec = "", key = ""] = /^settings-([a-z]+)-(.+)$/.exec(k) ?? [];
            const cur = b.settings[sec] ?? {};
            b.settings[sec] = cur;
            cur[key] = v === "true" ? true : v === "false" ? false : /^\d+$/.test(v) ? Number(v) : v;
          }
          return send(204);
        }
      }
      if (svc === "radarr" || svc === "sonarr") {
        if (req.headers["x-api-key"] !== `${svc}key`) return send(401);
        if (path === "/api/v3/qualityprofile") return send(200, [{ id: 4, name: "Mine" }]);
        if (path === "/api/v3/rootfolder") return send(200, [{ path: svc === "radarr" ? "/movies/" : "/tv" }]);
        if (path === "/api/v3/system/status") return send(200, {});
      }
      if (svc === "jellyfin" && path === "/System/Info/Public") return send(200, { Id: "jf-1" });
      send(404, { message: `${svc}${path}` });
    });
  });
  await new Promise<void>((r) => host.listen(0, "127.0.0.1", r));
  port = (host.address() as AddressInfo).port;
});
afterAll(() => host.close());
beforeEach(() => {
  state = fresh();
});

const endpoint = (service: Endpoint["service"], name: string, o: Partial<Endpoint> = {}): Endpoint => ({
  service,
  container: `${name}-id`,
  name,
  image: service,
  host: service,
  port: 1,
  urlBase: "",
  hostUrl: "",
  onNetwork: true,
  mounts: [],
  ...o,
});

/** A run context whose services all live on the fake host; every adopted one is on the loge network unless said. */
function context(config: Config, eps: Endpoint[] = []): Ctx {
  const store = new Store(tmp());
  const secrets = new Secrets(store, config);
  store.set("adopt.resolved", Object.fromEntries(eps.map((e) => [e.service, e])));
  secrets.set("seerr.apikey", "seerrkey");
  secrets.set("bazarr.apikey", "bazarrkey");
  secrets.set("radarr.apikey", "radarrkey");
  secrets.set("sonarr.apikey", "sonarrkey");
  return {
    config,
    store,
    secrets,
    docker: {} as Ctx["docker"],
    url: (svc) => `http://127.0.0.1:${port}/${svc}`,
    container: () => undefined,
    log: () => {},
  };
}

const full = () =>
  parseConfig({ ...base, adopt: { ...J, ...ARR, bazarr: { container: "subs" }, seerr: { container: "wishes" } } });
const fullEps = () => [
  endpoint("jellyfin", "jf"),
  endpoint("sonarr", "tv", { port: 8989 }),
  // reached through its published port, at the loge network's gateway
  endpoint("radarr", "films", { host: "172.20.0.1", port: 17878, onNetwork: false }),
  endpoint("bazarr", "subs"),
  endpoint("seerr", "wishes"),
];
const mine = (o: Partial<Server0>): Server0 => ({
  id: 0,
  name: "My Radarr",
  hostname: "films",
  port: 7878,
  apiKey: "radarrkey",
  activeProfileId: 1,
  activeDirectory: "/movies",
  is4k: false,
  isDefault: true,
  ...o,
});

describe("the one step on an adopted Seerr", () => {
  it("leaves a server it already has for that Radarr alone, and adds the missing Sonarr", async () => {
    state.seerr.radarr = [mine({})];
    const ctx = context(full(), fullEps());
    const r = await seerr.adopted(ctx);
    expect(r.status).toBe("done");
    expect(r.detail).toBe("added Sonarr (Loge) (Mine, /tv)");
    expect(state.seerr.radarr).toEqual([mine({})]);
    expect(state.seerr.sonarr).toEqual([
      expect.objectContaining({
        name: "Sonarr (Loge)",
        hostname: "sonarr",
        port: 8989,
        apiKey: "sonarrkey",
        activeProfileId: 4,
        activeDirectory: "/tv",
        isDefault: true,
      }),
    ]);
    expect(state.writes).toEqual(["POST /seerr/api/v1/settings/sonarr"]);

    // again: nothing to do, nothing written
    state.writes = [];
    const again = await seerr.adopted(ctx);
    expect(again).toEqual({
      status: "ok",
      detail: 'your own Seerr, on the same Jellyfin; Radarr: your server "My Radarr", Sonarr (Loge)',
    });
    expect(state.writes).toEqual([]);
  });

  it("never takes the default away from a server of the user's", async () => {
    // their own Radarr (not the one Loge uses) is the default
    state.seerr.radarr = [mine({ apiKey: "another", name: "Old Radarr" })];
    const ctx = context(
      parseConfig({ ...base, content: ["movies"], adopt: { ...J, seerr: { container: "wishes" } } }),
      [endpoint("jellyfin", "jf"), endpoint("seerr", "wishes")],
    );
    const r = await seerr.adopted(ctx);
    expect(r.detail).toContain('not as the default: requests still go to "Old Radarr"');
    expect(state.seerr.radarr.map((x) => [x.name, x.hostname, x.isDefault])).toEqual([
      ["Old Radarr", "films", true],
      // Loge's own Radarr, by its name on the loge network and into Loge's folder
      ["Radarr (Loge)", "radarr", false],
    ]);
    expect(state.seerr.radarr[1]?.activeDirectory).toBe("/media/Movies");
    const again = await seerr.adopted(ctx);
    expect(again.status).toBe("ok");
    expect(again.detail).toContain('Radarr (Loge) (not the default: requests go to "Old Radarr")');
    // once the user removes their own entry, Loge's becomes the default
    state.seerr.radarr.shift();
    expect((await seerr.adopted(ctx)).detail).toBe("updated Radarr (Loge) (Mine, /media/Movies)");
    expect(state.seerr.radarr.map((x) => [x.name, x.isDefault])).toEqual([["Radarr (Loge)", true]]);
  });

  it("removes only its own entry when the content no longer needs the app", async () => {
    state.seerr.sonarr = [
      mine({ name: "My Sonarr", apiKey: "x" }),
      mine({ id: 1, name: "Sonarr (Loge)", apiKey: "sonarrkey", isDefault: false }),
    ];
    state.seerr.radarr = [mine({})];
    const films = parseConfig({
      ...base,
      content: ["movies"],
      adopt: { ...J, radarr: { container: "films" }, seerr: { container: "wishes" } },
    });
    const r = await seerr.adopted(context(films, fullEps()));
    expect(r.detail).toBe("removed Sonarr (Loge)");
    expect(state.seerr.sonarr.map((x) => x.name)).toEqual(["My Sonarr"]);
  });

  it("refuses a Seerr that is not set up, not on Jellyfin, or on another Jellyfin, and writes nothing", async () => {
    const ctx = context(full(), fullEps());
    state.seerr.public = { initialized: false, mediaServerType: 4 };
    await expect(seerr.adopted(ctx)).rejects.toThrow(/has not been set up yet/);
    state.seerr.public = { initialized: true, mediaServerType: 1 };
    await expect(seerr.adopted(ctx)).rejects.toThrow(/not connected to a Jellyfin \(it uses Plex\)/);
    state.seerr.public = { initialized: true };
    await expect(seerr.adopted(ctx)).rejects.toThrow(/Overseerr works with Plex only/);
    state.seerr.public = { initialized: true, mediaServerType: 2 };
    state.seerr.jellyfin = { serverId: "other", ip: "10.0.0.9", port: 8096 };
    await expect(seerr.adopted(ctx)).rejects.toThrow(/belongs to another Jellyfin \(10.0.0.9:8096\)/);
    expect(state.writes).toEqual([]);
  });

  it("says so when the user's Seerr cannot reach a service by its name on the loge network", async () => {
    const eps = fullEps().map((e) => (e.service === "seerr" ? { ...e, onNetwork: false } : e));
    const ctx = context(full(), eps);
    // Radarr is reached through a host port: that address works from anywhere on this host
    expect(peerFrom(ctx, "seerr", "radarr", 7878)).toEqual({ host: "172.20.0.1", port: 17878, urlBase: "" });
    expect(() => peerFrom(ctx, "seerr", "sonarr", 8989)).toThrow(/is not on the loge network, so it cannot reach tv/);
    await expect(seerr.adopted(ctx)).rejects.toThrow(/allow Loge to connect it/);
    // with its own server entry for that Sonarr there is nothing to reach
    state.seerr.sonarr = [mine({ name: "TV", apiKey: "sonarrkey" })];
    state.seerr.radarr = [mine({})];
    expect((await seerr.adopted(ctx)).status).toBe("ok");
  });
});

describe("the one step on an adopted Bazarr", () => {
  it("connects it where it is connected to nothing, and leaves a connection it has", async () => {
    // the user connected Radarr themselves, by its name on their own network
    state.bazarr.settings.general = { use_sonarr: false, use_radarr: true };
    state.bazarr.settings.radarr = { ip: "films", port: 7878, base_url: "/", apikey: "radarrkey" };
    const ctx = context(full(), fullEps());
    const r = await bazarr.adopted(ctx);
    expect(r.status).toBe("done");
    expect(r.detail).toContain("connected to Sonarr, Radarr connected");
    expect(r.detail).toContain("no language profile yet");
    expect(state.bazarr.settings.radarr).toEqual({ ip: "films", port: 7878, base_url: "/", apikey: "radarrkey" });
    expect(state.bazarr.settings.sonarr).toMatchObject({ ip: "sonarr", port: 8989, apikey: "sonarrkey", ssl: false });
    expect(state.bazarr.settings.general).toEqual({ use_sonarr: true, use_radarr: true });
    // login, languages and everything else untouched
    expect(state.bazarr.settings.auth).toEqual({ type: null, apikey: "bazarrkey" });
    expect(state.writes).toEqual(["POST /bazarr/api/system/settings"]);

    state.writes = [];
    state.bazarr.profiles = [{ profileId: 1, name: "Deutsch" }];
    expect(await bazarr.adopted(ctx)).toEqual({
      status: "ok",
      detail: "your own Bazarr; Sonarr connected, Radarr connected",
    });
    expect(state.writes).toEqual([]);
  });

  it("never re-points a Bazarr that is connected to another Sonarr", async () => {
    state.bazarr.settings.general = { use_sonarr: true, use_radarr: false };
    state.bazarr.settings.sonarr = { ip: "10.0.0.5", port: 8989, base_url: "/", apikey: "someone-elses" };
    await expect(bazarr.adopted(context(full(), fullEps()))).rejects.toThrow(
      /connected to another Sonarr \(10.0.0.5:8989\) than the one Loge uses; Loge does not change that/,
    );
    expect(state.writes).toEqual([]);
  });
});

// ------------------------------------------------------------------ against a fake Docker

const inspect = (name: string, image: string, o: Partial<Inspect> = {}): Inspect => ({
  Id: `${name}-id`,
  Name: `/${name}`,
  Config: { Image: image, Env: [], Labels: {} },
  State: { Running: true, Status: "running", StartedAt: "2026-11-15T10:00:00Z" },
  HostConfig: { NetworkMode: "homelab" },
  Mounts: [],
  NetworkSettings: { Networks: { homelab: { IPAddress: "172.30.0.5" } }, Ports: {} },
  ...o,
});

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

const settingsJson = (o: { key?: string; type?: number; initialized?: boolean } = {}) =>
  JSON.stringify({
    main: { apiKey: o.key ?? "seerrkey", mediaServerType: o.type ?? 2 },
    public: { initialized: o.initialized ?? true },
    jellyfin: { ip: "media-box", serverId: "jf-1" },
  });

describe("finding and adopting them on a host", () => {
  /** published on a port of this machine where the fake host answers for both (it ignores the path prefix here) */
  const published = (p: number) => ({
    Networks: { homelab: { IPAddress: "172.30.0.5" } },
    Ports: { [`${p}/tcp`]: [{ HostIp: "0.0.0.0", HostPort: String(port) }] },
  });

  it("reports them as adoptable, with their keys from their own files, and only reads", async () => {
    const wishes = inspect("wishes", "ghcr.io/fallenbagel/jellyseerr:2.7");
    const subs = inspect("subs", "lscr.io/linuxserver/bazarr:1.6.2");
    const old = inspect("old-requests", "sct/overseerr:1.34");
    const jf = inspect("jf", "jellyfin/jellyfin:10.11");
    const { docker, calls } = fakeDocker([wishes, subs, old, jf], {
      "wishes-id:/app/config/settings.json": settingsJson(),
      "old-requests-id:/app/config/settings.json": JSON.stringify({
        main: { apiKey: "k" },
        public: { initialized: true },
      }),
      "subs-id:/config/config/config.yaml": "general:\n  port: 6767\nauth:\n  apikey: bazarrkey\n",
    });
    const config = parseConfig(base);
    const r = await adoptReport(docker, config, new Store(tmp(), { readOnly: true }), services);
    const by = (n: string) => r.found.find((f) => f.name === n);
    expect(by("wishes")).toMatchObject({
      kind: "seerr",
      title: "Jellyseerr",
      adoptable: true,
      key: { ok: true, detail: "readable (from its settings.json)" },
    });
    expect(by("subs")).toMatchObject({ adoptable: true, key: { ok: true, detail: "readable (from its config.yaml)" } });
    expect(by("old-requests")?.blocked).toContain("Overseerr works with Plex only");
    // Seerr goes with the Jellyfin; Bazarr not, without the user's Sonarr and Radarr
    expect(r.suggested).toEqual({
      jellyfin: { container: "jf", connect: true },
      seerr: { container: "wishes", connect: true },
    });
    expect(r.add.map((a) => a.id)).not.toContain("seerr");
    expect(r.add.map((a) => a.id)).toContain("bazarr");
    expect(r.changes.join("\n")).toContain('Jellyseerr: add Loge\'s Radarr and Sonarr as a server named "… (Loge)"');
    expect(r.changes.join("\n")).not.toContain("for Seerr");
    expect(r.problems.join("\n")).toContain("You already run Bazarr (subs); Loge adds its own next to it");
    expect(calls.every((x) => x.startsWith("GET "))).toBe(true);
    const text = formatReport(r);
    expect(text).toContain("wishes: Jellyseerr");
    expect(text).toContain("→ adopt as seerr");
    expect(text).toContain("→ not adoptable: Overseerr works with Plex only");

    // picked anyway, or one that cannot work: the panel shows why before anything is saved
    const bad = await adoptReport(docker, config, new Store(tmp(), { readOnly: true }), services, {
      seerr: { container: "old-requests", connect: true },
      bazarr: { container: "subs", connect: true },
    });
    const problems = bad.problems.join("\n");
    expect(problems).toContain("old-requests: Overseerr works with Plex only");
    expect(problems).toContain("can only be adopted together with your Jellyfin");
    expect(problems).toContain("your Bazarr can only be adopted together with your Sonarr and Radarr");
  });

  it("says in the report when the user's Seerr could not reach Loge's own Sonarr and Radarr", async () => {
    const wishes = inspect("wishes", "ghcr.io/seerr-team/seerr:v3.5.0", { NetworkSettings: published(5055) });
    const { docker } = fakeDocker([wishes, inspect("jf", "jellyfin/jellyfin:10.11")], {
      "wishes-id:/app/config/settings.json": settingsJson(),
    });
    const r = await adoptReport(docker, parseConfig(base), new Store(tmp(), { readOnly: true }), services, {
      jellyfin: { container: "jf", connect: true },
      seerr: { container: "wishes", connect: false },
    });
    expect(r.problems.join("\n")).toContain(
      "wishes reaches Loge's own Radarr and Sonarr only on the loge network: allow Loge to connect it.",
    );
  });

  it("takes their keys from settings.json and config.yaml during a run", async () => {
    // both fakes answer on the test host's port; the service prefix in the path is what a URL base would be
    const wishes = inspect("wishes", "ghcr.io/seerr-team/seerr:v3.5.0", {
      Config: { Image: "ghcr.io/seerr-team/seerr:v3.5.0", Env: ["CONFIG_DIRECTORY=/data"], Labels: {} },
      NetworkSettings: published(5055),
    });
    const subs = inspect("subs", "ghcr.io/hotio/bazarr:release", { NetworkSettings: published(6767) });
    const { docker, calls } = fakeDocker([wishes, subs], {
      "wishes-id:/data/settings.json": settingsJson(),
      "subs-id:/config/config/config.yaml": "general:\n  base_url: /bazarr\nauth:\n  apikey: bazarrkey\n",
    });
    const store = new Store(tmp());
    const config = {
      ...parseConfig(base),
      adopt: { bazarr: { container: "subs", connect: false }, seerr: { container: "wishes", connect: true } },
    } as Config;
    const ctx = { config, store, secrets: new Secrets(store, config), docker, log: () => {} };
    const r = await resolveAdopted(ctx, false);
    const bz = r.results.find((x) => x.service === "bazarr");
    expect(bz).toMatchObject({ step: "adopt", status: "done" });
    expect(bz?.detail).toContain("API key from its config.yaml");
    expect(store.secret("bazarr.apikey")).toBe("bazarrkey");
    expect(r.endpoints.find((e) => e.service === "bazarr")).toMatchObject({
      urlBase: "/bazarr",
      onNetwork: false,
      lanPort: port,
    });
    // the fake Seerr answers below /seerr only, so its key cannot be checked here: reading it is what this is about
    const se = r.results.find((x) => x.service === "seerr");
    expect(se?.detail).toContain("does not accept the API key (its settings.json)");
    expect(calls).toContain("POST /networks/loge/connect");
  });

  it("refuses an Overseerr, or a Seerr on Plex, before connecting anything", async () => {
    const old = inspect("old-requests", "lscr.io/linuxserver/overseerr:1.34", { NetworkSettings: published(5055) });
    const plex = inspect("wishes", "ghcr.io/seerr-team/seerr:v3.5.0", { NetworkSettings: published(5055) });
    const { docker, calls } = fakeDocker([old, plex], {
      "old-requests-id:/config/settings.json": JSON.stringify({ main: { apiKey: "k" }, public: { initialized: true } }),
      "wishes-id:/app/config/settings.json": settingsJson({ type: 1 }),
    });
    const store = new Store(tmp());
    for (const [name, why] of [
      ["old-requests", "Overseerr works with Plex only"],
      ["wishes", "Seerr is connected to Plex, not to a Jellyfin"],
    ] as const) {
      const config = { ...parseConfig(base), adopt: { seerr: { container: name, connect: true } } } as Config;
      const r = await resolveAdopted(
        { config, store, secrets: new Secrets(store, config), docker, log: () => {} },
        false,
      );
      expect(r.results[0]).toMatchObject({ service: "seerr", status: "failed" });
      expect(r.results[0]?.detail).toContain(why);
    }
    expect(calls.filter((x) => !x.startsWith("GET "))).toEqual([]);
  });
});
