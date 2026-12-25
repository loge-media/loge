// Loge can be found in the home network (docs/player.md §2.4.2): what it says, what it answers to, which container says
// it, and that nothing about it ever fails a run.
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFound } from "../scripts/find-loge.ts";
import { type Entry, readQuery, TYPE, writeAnswer, writeQuery } from "../src/announce/dns.ts";
import { identityFrom } from "../src/announce/run.ts";
import { answer, entries, goodbye, homeCards, inNetwork, SERVICE } from "../src/announce/service.ts";
import { containerSpec, type Service, specHash } from "../src/catalog.ts";
import { type Config, parseConfig } from "../src/config.ts";
import { type Ctx, Secrets, WARNING } from "../src/ctx.ts";
import { discovery, discoveryResult, lookAtHost, noHomeNetwork, setHostForTest } from "../src/discovery.ts";
import { type ContainerSummary, Docker } from "../src/docker.ts";
import { setOwnImageForTest } from "../src/own-image.ts";
import { serverId } from "../src/player/server-id.ts";
import { services } from "../src/plugins/index.ts";
import { reconcile, waitHealthy } from "../src/reconcile.ts";
import { Store } from "../src/secrets.ts";
import { SESSION, TOKEN } from "../src/wire/player.ts";

const ME = { id: "9f2c0a1b2c3d4e5f60718293a4b5c6d7", port: 8090, api: 1 };
const all = entries(ME, "192.168.1.10");
const ask = (name: readonly string[], type: number, known: Entry[] = []) =>
  readQuery(writeQuery([{ name, type }], known, 7));
const types = (list: Entry[] | undefined) => list?.map((e) => e.type);

describe("what Loge says", () => {
  it("is the name, the address, the port and the protocol's version, and nothing else", () => {
    const m = writeAnswer(all);
    expect(readFound(m)).toEqual({
      name: "Loge 9f2c",
      host: "loge-9f2c.local",
      address: "192.168.1.10",
      port: 8090,
      txt: { v: "1", id: ME.id, api: "1" },
      ttl: 120,
    });
    expect(m.length).toBeLessThan(512);
  });

  it("says goodbye with the same records and no time to live", () => {
    const bye = goodbye(ME, "192.168.1.10");
    expect(readFound(writeAnswer(bye))?.ttl).toBe(0);
    // all but the list of kinds of service, which another Loge in the network may still need
    expect(bye.map((e) => e.data)).toEqual(all.slice(0, -1).map((e) => e.data));
  });
});

describe("what Loge answers", () => {
  it("everything at once to a search, so an app needs one question", () => {
    const q = ask(SERVICE, TYPE.PTR);
    const a = q && answer(q, all);
    expect(types(a?.answers)).toEqual([TYPE.PTR]);
    expect(types(a?.more)).toEqual([TYPE.SRV, TYPE.TXT, TYPE.A, TYPE.NSEC]);
  });

  it("in capitals too, and not to a search for something else", () => {
    expect(answer(ask(["_LOGE", "_TCP", "LOCAL"], TYPE.PTR) as never, all)).toBeDefined();
    expect(answer(ask(["_airplay", "_tcp", "local"], TYPE.PTR) as never, all)).toBeUndefined();
    expect(answer(ask(["loge", "local"], TYPE.A) as never, all)).toBeUndefined();
  });

  it("not to an app that knows it already, but to one whose knowledge runs out", () => {
    const [mine] = all as [Entry];
    expect(answer(ask(SERVICE, TYPE.PTR, [mine]) as never, all)).toBeUndefined();
    expect(answer(ask(SERVICE, TYPE.PTR, [{ ...mine, ttl: 30 }]) as never, all)).toBeDefined();
  });

  it("that there is no IPv6 address, so an iPhone does not wait for one", () => {
    const host = ["loge-9f2c", "local"];
    expect(types(answer(ask(host, TYPE.AAAA) as never, all)?.answers)).toEqual([TYPE.NSEC]);
    expect(types(answer(ask(host, TYPE.A) as never, all)?.answers)).toEqual([TYPE.A]);
  });

  it("to the question which services there are at all", () => {
    const a = answer(ask(["_services", "_dns-sd", "_udp", "local"], TYPE.PTR) as never, all);
    expect(types(a?.answers)).toEqual([TYPE.PTR]);
  });

  it("with the number and the question, to a program that only knows ordinary DNS", () => {
    const q = ask(SERVICE, TYPE.PTR);
    const a = q && answer(q, all);
    const m = writeAnswer(a?.answers ?? [], a?.more, q);
    expect(m.readUInt16BE(0)).toBe(7);
    expect(m.readUInt16BE(4)).toBe(1);
    expect(readFound(m)?.ttl).toBe(10);
  });

  it("nothing to what is not a question", () => {
    const loop = Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0xc0, 12, 0, 12, 0, 1]);
    const forward = Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0xc0, 40, 0, 12, 0, 1]);
    const cut = writeQuery([{ name: SERVICE, type: TYPE.PTR }]).subarray(0, 20);
    for (const b of [Buffer.alloc(0), Buffer.from("hello"), writeAnswer(all), loop, forward, cut])
      expect(readQuery(b)).toBeUndefined();
  });
});

describe("the home network", () => {
  const card = (address: string, netmask = "255.255.255.0") =>
    [{ address, netmask, family: "IPv4", internal: false, mac: "", cidr: null }] as never;

  it("is a real network card with an address for use at home", () => {
    const cards = homeCards({
      lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", internal: true, mac: "", cidr: null }],
      enp3s0: card("192.168.1.10"),
      wlan0: card("10.0.0.7"),
      br0: card("172.16.4.2"),
      docker0: card("172.17.0.1"),
      "br-0123456789ab": card("172.18.0.1"),
      veth12ab: card("172.18.0.9"),
      tailscale0: card("100.64.0.3"),
      wg0: card("10.8.0.1"),
      eth1: card("203.0.113.5"),
    });
    expect(cards.map((c) => c.name)).toEqual(["enp3s0", "wlan0", "br0"]);
  });

  it("ends where the card's network ends", () => {
    const c = { name: "eth0", address: "192.168.1.10", netmask: "255.255.255.0" };
    expect(inNetwork("192.168.1.200", c)).toBe(true);
    expect(inNetwork("192.168.2.1", c)).toBe(false);
    expect(inNetwork("10.200.3.4", { name: "eth0", address: "10.129.0.1", netmask: "255.0.0.0" })).toBe(true);
  });

  it("is out of reach where Docker runs in a virtual machine or without root", () => {
    expect(noHomeNetwork({ OperatingSystem: "Docker Desktop" })).toContain("Docker Desktop");
    expect(noHomeNetwork({ OperatingSystem: "OrbStack" })).toContain("OrbStack");
    expect(noHomeNetwork({ OperatingSystem: "Ubuntu 24.04", Name: "colima" })).toBeDefined();
    expect(
      noHomeNetwork({ OperatingSystem: "Ubuntu 24.04", KernelVersion: "6.6-microsoft-standard-WSL2" }),
    ).toBeDefined();
    expect(noHomeNetwork({ OperatingSystem: "Debian", SecurityOptions: ["name=rootless"] })).toBeDefined();
    expect(
      noHomeNetwork({ OperatingSystem: "Debian", SecurityOptions: ["name=seccomp,profile=builtin"] }),
    ).toBeUndefined();
  });
});

const dir = mkdtempSync(join(tmpdir(), "loge-announce-"));
const IMAGE = `sha256:${"a".repeat(64)}`;
writeFileSync(join(dir, "debrid.key"), "k\n");
writeFileSync(join(dir, "admin.pass"), "correct horse\n");
const raw = {
  version: 1,
  storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
  mode: "hybrid",
  plugins: ["core", "downloads", "streaming", "requests", "subtitles", "favourites", "player"],
  sources: { debrid: { provider: "example", keyFile: join(dir, "debrid.key") } },
  admin: { user: "admin", passwordFile: join(dir, "admin.pass") },
};
const lan = parseConfig(raw);
const off = parseConfig({ ...raw, access: { discovery: false } });
const store = new Store(dir);
const list = (c: Config) => services(c, new Secrets(store, c));
const mine = (c: Config) => list(c).find((s) => s.id === "discovery") as Service;

beforeEach(() => {
  setOwnImageForTest(IMAGE);
  setHostForTest(undefined);
});
afterEach(() => {
  setOwnImageForTest(undefined);
  setHostForTest(null);
});

describe("the container", () => {
  it("is the only one on the host's network, in every way to reach Loge", () => {
    const configs = [
      lan,
      off,
      parseConfig({ ...raw, plugins: ["core", "downloads"] }),
      parseConfig({ ...raw, mode: "streaming", plugins: ["core", "streaming", "player"] }),
      parseConfig({ ...raw, hardware: { transcode: "vaapi" } }),
      parseConfig({ ...raw, access: { mode: "domain", domain: "example.org", email: "a@example.org" } }),
      parseConfig({ ...raw, access: { mode: "proxy" } }),
      parseConfig({ ...raw, access: { mode: "tailscale" } }),
    ];
    for (const c of configs) {
      const onHost = list(c).filter((s) => containerSpec(s, "x").network !== "loge");
      const want = c.plugins.includes("player") && c.access.discovery ? ["discovery"] : [];
      expect(onHost.map((s) => s.id)).toEqual(want);
    }
  });

  it("cannot be another one, and not with data or an open port", () => {
    const d = mine(lan);
    expect(() => containerSpec({ ...d, id: "player" }, "x")).toThrow(/host's network/);
    expect(() => containerSpec({ ...d, spec: { ...d.spec, mounts: ["/srv:/srv"] } }, "x")).toThrow(/host's network/);
    expect(() => containerSpec({ ...d, ports: { "80": "80/tcp" } }, "x")).toThrow(/host's network/);
  });

  it("has no right, no data and no secret", () => {
    const spec = containerSpec(mine(lan), "x");
    expect(spec).toMatchObject({
      image: IMAGE,
      cmd: ["announce"],
      user: "1000:1000",
      readOnly: true,
      capDrop: ["ALL"],
      noNewPrivileges: true,
      healthcheck: { test: ["NONE"] },
      aliases: [],
      ports: {},
    });
    expect(spec.mounts).toBeUndefined();
    // the image declares a volume at /data, which Docker would fill in, writable
    expect(spec.tmpfs?.["/data"]).toMatch(/^ro,/);
    const secrets = new Secrets(store, lan);
    // the public id of GET /api/health, from which nobody gets back to the secret
    expect(spec.env).toEqual({
      LOGE_ANNOUNCE_ID: serverId(secrets.get(SESSION)),
      LOGE_ANNOUNCE_PORT: "8090",
      LOGE_ANNOUNCE_API: "1",
    });
    expect(JSON.stringify(spec)).not.toContain(secrets.get(SESSION));
    expect(JSON.stringify(spec)).not.toContain(secrets.get(TOKEN));
    expect(identityFrom(spec.env as NodeJS.ProcessEnv)).toMatchObject({ port: 8090, api: 1 });
    expect(() => identityFrom({})).toThrow(/LOGE_ANNOUNCE_ID/);
  });

  it("is on in an installation from before the switch, and not planned where it cannot work", () => {
    expect(parseConfig({ ...raw, access: { mode: "lan" } }).access.discovery).toBe(true);
    expect(mine(lan)).toBeDefined();
    expect(mine(off)).toBeUndefined();
    setHostForTest("Docker Desktop …");
    expect(mine(lan)).toBeUndefined();
    expect(list(lan).some((s) => s.id === "player")).toBe(true);
  });

  it("asks Docker for the host's network without a name in it", async () => {
    let body = "";
    const server = createServer((req, res) => {
      req.on("data", (d) => {
        body += d;
      });
      req.on("end", () => {
        res.writeHead(req.url === "/version" ? 200 : 201, { "Content-Type": "application/json" });
        res.end(JSON.stringify(req.url === "/version" ? { ApiVersion: "1.47" } : { Id: "x" }));
      });
    });
    const socket = join(dir, "docker.sock");
    await new Promise<void>((ok) => server.listen(socket, ok));
    try {
      await new Docker(socket).create(containerSpec(mine(lan), "x"));
    } finally {
      server.close();
    }
    const sent = JSON.parse(body);
    expect(sent.HostConfig.NetworkMode).toBe("host");
    expect(sent.HostConfig.SecurityOpt).toEqual(["no-new-privileges"]);
    expect(sent.NetworkingConfig).toBeUndefined();
    expect(sent.HostConfig.PortBindings).toEqual({});
  });
});

describe("a run", () => {
  function host(broken = false) {
    const containers: ContainerSummary[] = [];
    const calls: string[] = [];
    const docker = {
      ensureNetwork: async () => {},
      hasImage: async () => true,
      listContainers: async () => containers.map((c) => ({ ...c })),
      listVolumes: async () => [],
      create: async (spec: { name: string; labels: Record<string, string> }) => {
        containers.push({ Id: spec.name, Names: [`/${spec.name}`], Labels: spec.labels, State: "created" } as never);
        return spec.name;
      },
      start: async (id: string) => {
        if (broken) throw new Error("host network is not allowed here");
        calls.push(`start ${id}`);
        for (const c of containers) if (c.Id === id) c.State = "running";
      },
      stop: async (id: string) => {
        calls.push(`stop ${id}`);
        for (const c of containers) if (c.Id === id) c.State = "exited";
      },
      remove: async (id: string) => {
        calls.push(`remove ${id}`);
        containers.splice(
          containers.findIndex((c) => c.Id === id),
          1,
        );
      },
    };
    const ctx = {
      docker,
      log: () => {},
      store: { get: () => undefined, set: () => {} },
    } as unknown as Ctx;
    return { ctx, calls, containers };
  }

  it("starts it, leaves it alone, and stops and removes it once it is switched off", async () => {
    const h = host();
    const d = mine(lan);
    const seed = async () => {};
    expect((await reconcile(h.ctx, [d], seed)).results[0]?.status).toBe("done");
    expect((await reconcile(h.ctx, [d], seed)).results[0]).toMatchObject({ status: "ok", detail: "unchanged" });
    expect((await reconcile(h.ctx, [], seed)).results).toHaveLength(1);
    expect(h.calls).toEqual(["start loge-discovery", "stop loge-discovery", "remove loge-discovery"]);
    expect((await reconcile(h.ctx, [], seed)).results).toEqual([]);
  });

  it("removes one that an older release had only stopped", async () => {
    const h = host();
    await reconcile(h.ctx, [mine(lan)], async () => {});
    for (const c of h.containers) c.State = "exited";
    await reconcile(h.ctx, [], async () => {});
    expect(h.containers).toEqual([]);
  });

  it("does not fail when it cannot start, and does not wait for it", async () => {
    const h = host(true);
    const d = mine(lan);
    const r = await reconcile(h.ctx, [d], async () => {});
    expect(r.results).toEqual([
      {
        service: "discovery",
        step: "container",
        status: "ok",
        detail: `${WARNING}not running: host network is not allowed here`,
      },
    ]);
    expect(await waitHealthy(h.ctx, [d], new Map([["discovery", "x"]]))).toEqual([]);
  });
});

describe("what the panel says", () => {
  const docker = (state?: object | string, running = true, info: object = {}) =>
    ({
      info: async () => info,
      inspect: async () => ({ Id: "x", State: { Running: running, Status: running ? "running" : "exited" } }),
      exec: async () =>
        state === undefined
          ? { code: 1, output: "cat: no such file" }
          : { code: 0, output: typeof state === "string" ? state : JSON.stringify(state) },
    }) as unknown as Docker;

  it("that the apps find Loge, and at which address", async () => {
    const d = await discovery(docker({ state: "on", addresses: ["192.168.1.10"] }), lan);
    expect(d).toMatchObject({ state: "on", addresses: ["192.168.1.10"] });
    const r = await discoveryResult({ docker: docker({ state: "on", addresses: [] }), config: lan });
    expect(r).toMatchObject({ status: "ok" });
    expect(r.detail).not.toContain(WARNING);
  });

  it("what is in the way, as a warning and never as a failure", async () => {
    for (const [d, word] of [
      [docker({ state: "taken", addresses: [], error: "bind EADDRINUSE" }), /UDP 5353/],
      [docker({ state: "no-network", addresses: [] }), /no address of a home network/],
      [docker({ state: "failed", addresses: [], error: "EPERM" }), /EPERM/],
      [docker("not json"), /do not find Loge/],
      [docker(undefined, false), /not running/],
      [docker(undefined), /Starting/],
    ] as const) {
      const r = await discoveryResult({ docker: d, config: lan }, 20, 5);
      expect(r.status).toBe("ok");
      expect(r.detail).toMatch(word);
      expect(r.detail?.startsWith(WARNING)).toBe(true);
    }
  });

  it("that the search does not work with Docker Desktop, which is no warning", async () => {
    setHostForTest(null);
    const d = docker(undefined, false, { OperatingSystem: "Docker Desktop" });
    await lookAtHost(d);
    expect(mine(lan)).toBeUndefined();
    const r = await discoveryResult({ docker: d, config: lan });
    expect(r.detail).toMatch(/does not work on this computer: Docker Desktop/);
    expect(r.detail).not.toContain(WARNING);
  });

  it("that it is switched off, without a look at Docker", async () => {
    expect((await discovery({} as Docker, off)).state).toBe("off");
  });
});

it("a hash of a container on Loge's network does not know about any of this", () => {
  const s: Service = { id: "app", plugin: "core", spec: { image: "example/app:1" } };
  expect(specHash({ ...s, hostNetwork: false, optional: true })).toBe(specHash(s));
});
