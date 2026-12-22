// A host port that one of Loge's own services needs and a container of the user's already holds: said in the Existing
// stack report, before Install fails on it. And what the Access page learns about ports 80/443 and a reverse proxy.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { frontDoor, lanAddress } from "../src/access.ts";
import { JELLYFIN_KEY_FOR, portClashes } from "../src/adopt/report.ts";
import { type AdoptDocker, adoptReport, type Inspect } from "../src/adopt.ts";
import type { Service } from "../src/catalog.ts";
import { parseConfig } from "../src/config.ts";
import type { ContainerSummary } from "../src/docker.ts";
import { services } from "../src/plugins/index.ts";
import { Store } from "../src/secrets.ts";
import { showsAdopt } from "../web/src/lib/steps.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "loge-ports-"));
const config = (extra: Record<string, unknown> = {}) =>
  parseConfig({
    version: 1,
    storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
    mode: "download",
    plugins: ["core", "requests", "downloads"],
    ...extra,
  });

interface Fixture {
  name: string;
  image: string;
  /** host ports it publishes */
  ports?: number[];
  hostNetwork?: boolean;
  state?: string;
  labels?: Record<string, string>;
}

function docker(list: Fixture[]): AdoptDocker {
  const inspect = (c: Fixture): Inspect => ({
    Id: `${c.name}-id`,
    Name: `/${c.name}`,
    Config: { Image: c.image, Env: [], Labels: c.labels ?? {} },
    State: { Running: (c.state ?? "running") === "running", Status: c.state ?? "running", StartedAt: "" },
    HostConfig: { NetworkMode: c.hostNetwork ? "host" : "homelab" },
    Mounts: [],
    NetworkSettings: {
      Networks: c.hostNetwork ? {} : { homelab: { IPAddress: "172.30.0.5" } },
      Ports: Object.fromEntries((c.ports ?? []).map((p) => [`${p}/tcp`, [{ HostIp: "0.0.0.0", HostPort: `${p}` }]])),
    },
  });
  return {
    listContainers: async (label?: string) =>
      list
        .filter((c) => !label || c.labels?.["loge.managed"] === "true")
        .map(
          (c): ContainerSummary => ({
            Id: `${c.name}-id`,
            Names: [`/${c.name}`],
            Image: c.image,
            State: c.state ?? "running",
            Labels: c.labels ?? {},
            Ports: (c.ports ?? []).map((p) => ({ PrivatePort: p, PublicPort: p, Type: "tcp", IP: "0.0.0.0" })),
          }),
        ),
    raw: async (_m: string, path: string) => {
      const name = decodeURIComponent(/\/containers\/([^/]+)\/json/.exec(path)?.[1] ?? "");
      const c = list.find((x) => x.name === name || `${x.name}-id` === name);
      return c
        ? { status: 200, body: Buffer.from(JSON.stringify(inspect(c))) }
        : { status: 404, body: Buffer.from("") };
    },
    call: (async () => undefined) as AdoptDocker["call"],
    readFile: async () => null,
  };
}
const report = (list: Fixture[], adopt?: Record<string, { container: string; connect: boolean }>, c = config()) =>
  adoptReport(docker(list), c, new Store(tmp(), { readOnly: true }), services, adopt);

describe("a host port one of Loge's own services needs", () => {
  const jf: Fixture = { name: "jf", image: "jellyfin/jellyfin:10.11", ports: [8096] };

  it("is named when the user's own Jellyfin holds it and Loge's own is chosen", async () => {
    const r = await report([jf], {});
    expect(r.clashes).toEqual([{ port: 8096, container: "jf", service: "jellyfin", kind: "jellyfin" }]);
    const text = r.problems.join("\n");
    expect(text).toMatch(/Port 8096 on this host is taken by your Jellyfin \(jf\)/);
    expect(text).toMatch(/Loge's own Jellyfin needs that port/);
    expect(text).toMatch(/Pick yours above/);
  });

  it("is no problem once that container is the one Loge uses", async () => {
    const r = await report([jf], { jellyfin: { container: "jf", connect: true } });
    expect(r.clashes).toEqual([]);
    expect(r.problems.join("\n")).not.toMatch(/Port 8096/);
  });

  it("is found for a Jellyfin on the host network, which publishes no port", async () => {
    const r = await report([{ name: "jf", image: "jellyfin/jellyfin:10.11", hostNetwork: true }], {});
    expect(r.clashes.map((c) => c.port)).toEqual([8096]);
  });

  it("is named for a container Loge does not know, and that alone shows the step in the wizard", async () => {
    const r = await report([{ name: "wiki", image: "example/wiki:1", ports: [5055] }], {});
    expect(r.found).toEqual([]);
    expect(r.clashes).toEqual([{ port: 5055, container: "wiki", service: "seerr" }]);
    expect(r.problems.join("\n")).toMatch(
      /Port 5055 on this host is taken by the container wiki\. Loge's own Seerr needs that port.*Stop that container, or move it to another port/s,
    );
    expect(showsAdopt(r)).toBe(true);
    expect(showsAdopt({ ...r, clashes: [] })).toBe(false);
  });

  it("ignores stopped containers, Loge's own, and ports nothing of Loge's needs", async () => {
    const r = await report(
      [
        { ...jf, state: "exited" },
        { name: "web", image: "nginx:1", ports: [9999] },
        {
          name: "loge-seerr",
          image: "ghcr.io/seerr-team/seerr:v3",
          ports: [5055],
          labels: { "loge.managed": "true", "loge.service": "seerr" },
        },
      ],
      {},
    );
    expect(r.clashes).toEqual([]);
  });

  it("covers ports 80 and 443 with an own domain", async () => {
    const c = config({ access: { mode: "domain", domain: "example.com" } });
    const r = await report([{ name: "edge", image: "traefik:v3", ports: [80, 443] }], {}, c);
    expect(r.clashes.map((x) => x.port)).toEqual([80, 443]);
    expect(r.problems.join("\n")).toMatch(/Port 80 .*edge.*Loge's own Caddy \(for your domain\) needs that port/s);
  });
});

describe("a port Loge binds on one address only", () => {
  const caddy = { id: "caddy", ports: { "127.0.0.1:48080": "48080/tcp", "8096": "8096/tcp" } } as unknown as Service;
  const holder = (ip: string, port: number): ContainerSummary => ({
    Id: "x-id",
    Names: ["/x"],
    Image: "example/x:1",
    State: "running",
    Labels: {},
    Ports: [{ PrivatePort: port, PublicPort: port, Type: "tcp", IP: ip }],
  });

  it("clashes with a container on that address, and with one on every address", () => {
    expect(portClashes([caddy], [holder("127.0.0.1", 48080)], [])).toEqual([
      { port: 48080, address: "127.0.0.1", container: "x", service: "caddy" },
    ]);
    expect(portClashes([caddy], [holder("0.0.0.0", 48080)], []).map((c) => c.port)).toEqual([48080]);
    expect(portClashes([caddy], [holder("::", 48080)], []).map((c) => c.port)).toEqual([48080]);
  });

  it("does not clash with a container on another address", () => {
    expect(portClashes([caddy], [holder("192.0.2.7", 48080)], [])).toEqual([]);
  });

  it("is in the way of a port Loge wants on every address, too", () => {
    expect(portClashes([caddy], [holder("127.0.0.1", 8096)], [])).toEqual([
      { port: 8096, container: "x", service: "caddy" },
    ]);
  });
});

describe("what the Access page learns about this host's front door", () => {
  it("finds who holds 80 and 443, and a reverse proxy by its image", async () => {
    const d = docker([
      { name: "edge", image: "traefik:v3.1", ports: [80, 443, 8081] },
      { name: "wiki", image: "example/wiki:1", ports: [3000] },
    ]);
    expect(await frontDoor(d)).toEqual({
      taken: [
        { port: 80, container: "edge" },
        { port: 443, container: "edge" },
      ],
      proxy: { container: "edge", title: "Traefik" },
    });
  });

  it("knows Nginx Proxy Manager and a Caddy of the user's, but not Loge's own Caddy", async () => {
    expect(
      (await frontDoor(docker([{ name: "npm", image: "jc21/nginx-proxy-manager:2", ports: [81] }]))).proxy,
    ).toEqual({ container: "npm", title: "Nginx Proxy Manager" });
    expect((await frontDoor(docker([{ name: "c", image: "caddy:2" }]))).proxy).toEqual({
      container: "c",
      title: "Caddy",
    });
    const own = await frontDoor(
      docker([{ name: "loge-caddy", image: "caddy:2", ports: [80, 443], labels: { "loge.managed": "true" } }]),
    );
    expect(own).toEqual({ taken: [], proxy: null });
  });

  it("has nothing to say on a host without either", async () => {
    expect(await frontDoor(docker([{ name: "wiki", image: "example/wiki:1", ports: [3000] }]))).toEqual({
      taken: [],
      proxy: null,
    });
  });
});

describe("this host's address on the LAN", () => {
  const helper = (output: string, code = 0) => {
    const runs: { cmd: string[]; network?: string }[] = [];
    const d = {
      hasImage: async () => true,
      runOnce: async (_img: string, cmd: string[], _mounts: string[], network?: string) => {
        runs.push({ cmd, network });
        return { code, output };
      },
    } as unknown as Parameters<typeof lanAddress>[0];
    return { d, runs };
  };

  it("is asked on the host's network and read from the route's source address", async () => {
    const { d, runs } = helper("192.168.1.20\n");
    expect(await lanAddress(d)).toBe("192.168.1.20");
    expect(runs[0]?.network).toBe("host");
  });

  it("is unknown rather than wrong: no route, a failed helper, loopback or something that is no address", async () => {
    expect(await lanAddress(helper("").d)).toBeNull();
    expect(await lanAddress(helper("192.168.1.20\n", 1).d)).toBeNull();
    expect(await lanAddress(helper("127.0.0.1\n").d)).toBeNull();
    expect(await lanAddress(helper("ip: not found\n").d)).toBeNull();
    // no helper image yet: no download while a page waits, the answer is "unknown"
    const none = helper("192.168.1.20\n");
    const without = { ...none.d, hasImage: async () => false, pull: async () => Promise.reject(new Error("pulled")) };
    expect(await lanAddress(without as unknown as Parameters<typeof lanAddress>[0])).toBeNull();
    expect(none.runs).toEqual([]);
    const broken = { hasImage: async () => true, runOnce: async () => Promise.reject(new Error("no docker")) };
    expect(await lanAddress(broken as unknown as Parameters<typeof lanAddress>[0])).toBeNull();
  });
});

describe("a Jellyfin key the user pasted", () => {
  // no database to read a key from in this fixture
  const jf: Fixture = { name: "jf", image: "jellyfin/jellyfin:10.11", ports: [18096] };
  const adopt = { jellyfin: { container: "jf", connect: true } };

  it("is asked for while none is saved", async () => {
    const r = await report([jf], adopt);
    expect(r.found[0]?.key).toMatchObject({ ok: false });
    expect(r.found[0]?.key?.saved).toBeUndefined();
    expect(r.problems.join("\n")).toMatch(/API key not readable/);
  });

  it("counts as there once saved, instead of being asked for again", async () => {
    const dir = tmp();
    const w = new Store(dir);
    w.setSecret("jellyfin.apikey", "fixture-key");
    w.set(JELLYFIN_KEY_FOR, "jf");
    const r = await adoptReport(docker([jf]), config(), new Store(dir, { readOnly: true }), services, adopt);
    expect(r.found[0]?.key).toMatchObject({ ok: false, saved: true });
    expect(r.problems.join("\n")).not.toMatch(/API key/);
  });

  it("is asked for when the stored key is Loge's own Jellyfin's, or was pasted for another container", async () => {
    const dir = tmp();
    const w = new Store(dir);
    w.setSecret("jellyfin.apikey", "fixture-key");
    const ro = () => new Store(dir, { readOnly: true });
    const own = await adoptReport(docker([jf]), config(), ro(), services, adopt);
    expect(own.found[0]?.key?.saved).toBeUndefined();
    expect(own.problems.join("\n")).toMatch(/API key not readable/);
    w.set(JELLYFIN_KEY_FOR, "another-jellyfin");
    const other = await adoptReport(docker([jf]), config(), ro(), services, adopt);
    expect(other.found[0]?.key?.saved).toBeUndefined();
    expect(other.problems.join("\n")).toMatch(/API key not readable/);
  });
});
