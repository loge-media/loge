// Torrents through the user's VPN. What only a real tunnel can show is in scripts/smoke-vpn.sh.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { containerSpec, type Service, specHash } from "../src/catalog.ts";
import { type Config, parseConfig, usesVpn } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import { type ContainerSpec, type ContainerSummary, type Docker, untarFirst } from "../src/docker.ts";
import { Desired } from "../src/panel/desired.ts";
import { jobs, services } from "../src/plugins/index.ts";
import { reconcile } from "../src/reconcile.ts";
import { Store } from "../src/secrets.ts";
import { COUNTRY_IDS, parseWireguard, VPN_PROVIDERS, vpnLoginProblem } from "../src/vpnProviders.ts";
import { preseedQbit } from "../src/wire/downloads.ts";
import { preseedVpn, throughVpn, vpnJob, vpnProbe, vpnProblem, wireguardConf } from "../src/wire/vpn.ts";

const KEY = Buffer.alloc(32, 7).toString("base64");
const PEER = Buffer.alloc(32, 9).toString("base64");
const WG = `# made up
[Interface]
PrivateKey = ${KEY}
Address = 10.64.0.2/32,fc00::2/128
DNS = 10.64.0.1

[Peer]
PublicKey = ${PEER} # the server
AllowedIPs = 0.0.0.0/0,::/0
Endpoint = 192.0.2.10:51820
`;
const pem = (kind: string) => `-----BEGIN ${kind}-----\nZml4dHVyZQ==\n-----END ${kind}-----\n`;

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loge-vpn-"));
  store = new Store(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const configOf = (sources: unknown, more: Record<string, unknown> = {}): Config =>
  parseConfig({
    version: 1,
    storage: { media: "/m", downloads: "/m/dl" },
    mode: "download",
    plugins: ["core", "downloads"],
    admin: { user: "admin" },
    sources,
    ...more,
  });
const nord = { vpn: { provider: "nordvpn", country: "CH" } };
const saveLogin = (provider: string, login: object) =>
  store.setSecret("vpn.json", JSON.stringify({ provider, ...login }));

describe("the providers", () => {
  it("offers ten by name and any other with a WireGuard file, each with its own pages and without referral codes", () => {
    expect(VPN_PROVIDERS.filter((p) => p.id !== "other")).toHaveLength(10);
    for (const p of VPN_PROVIDERS.filter((x) => x.id !== "other")) {
      for (const link of [p.loginUrl, p.signUpUrl]) {
        const u = new URL(link ?? "");
        expect(u.protocol, p.id).toBe("https:");
        expect(u.search + u.hash, p.id).toBe("");
      }
      expect(p.where, p.id).not.toBe("");
    }
  });

  it("makes a complete container for every provider and country, with no login in it", () => {
    for (const p of VPN_PROVIDERS)
      for (const country of p.id === "other" ? COUNTRY_IDS.slice(0, 1) : COUNTRY_IDS) {
        saveLogin(p.id, { user: "fixture-user", password: "fixture-pass", file: WG });
        const c = configOf({ vpn: { provider: p.id, country } });
        const vpn = services(c, new Secrets(store, c)).find((s) => s.id === "vpn");
        const env = vpn?.spec.env ?? {};
        expect(env.VPN_TYPE).toBe(p.login === "file" ? "wireguard" : "openvpn");
        expect(!!(env.SERVER_COUNTRIES || env.SERVER_REGIONS)).toBe(p.id !== "other");
        expect(JSON.stringify(vpn)).not.toMatch(/fixture-|PrivateKey/);
      }
  });
});

describe("the login", () => {
  it("reads a provider's WireGuard file", () => {
    expect(parseWireguard(WG.replaceAll("\n", "\r\n"))).toEqual({
      privateKey: KEY,
      addresses: ["10.64.0.2/32"],
      publicKey: PEER,
      endpoint: { host: "192.0.2.10", port: 51820 },
    });
  });

  it("writes only what gluetun needs: nothing that could run a command, no server where gluetun picks one", async () => {
    const evil = WG.replace("DNS =", "PostUp = curl example.org\nDNS =");
    expect(await wireguardConf(evil, false)).toBe(`[Interface]\nPrivateKey = ${KEY}\nAddress = 10.64.0.2/32\n[Peer]\n`);
    expect(await wireguardConf(evil, true)).toContain(`PublicKey = ${PEER}\nEndpoint = 192.0.2.10:51820\n`);
  });

  it.each([
    ["nordvpn", {}, /Enter the user name and password from NordVPN/],
    ["nordvpn", { user: "a", password: "  " }, /Enter the user name/],
    ["nordvpn", { user: "a\nb", password: "c" }, /one line each/],
    ["nordvpn", { user: "a", password: "b" }, undefined],
    ["mullvad", {}, /WireGuard file from Mullvad/],
    ["mullvad", { file: "a film" }, /not a WireGuard file/],
    ["mullvad", { file: WG.replace(KEY, "cut") }, /PrivateKey .* not complete/],
    ["mullvad", { file: WG.replace(/^Address.*$/m, "Address = fc00::2/128") }, /no IPv4 address/],
    ["mullvad", { file: WG.replace(/^Endpoint.*$/m, "") }, undefined],
    ["other", { file: WG.replace(/^Endpoint.*$/m, "") }, /names no server/],
    ["other", { file: WG.replace("192.0.2.10", "[2001:db8::1]") }, /IPv6/],
    ["other", { file: WG }, undefined],
    ["windscribe", { file: WG }, /PresharedKey/],
    ["cyberghost", { user: "a", password: "b" }, /client\.crt/],
    [
      "cyberghost",
      { user: "a", password: "b", certificate: pem("CERTIFICATE"), key: pem("CERTIFICATE") },
      /client\.key/,
    ],
    ["cyberghost", { user: "a", password: "b", certificate: pem("CERTIFICATE"), key: pem("PRIVATE KEY") }, undefined],
    ["nobody", { user: "a", password: "b" }, /does not know/],
  ])("checks it for %s: %j", (id, login, problem) => {
    const is = vpnLoginProblem(id, login);
    if (problem) expect(is).toMatch(problem);
    else expect(is).toBeUndefined();
  });

  it("goes into the container as files, and a provider without a login makes none", async () => {
    let put: Buffer | undefined;
    const asked: string[][] = [];
    const logs: string[] = [];
    const config = configOf(nord);
    const ctx = {
      config,
      store,
      secrets: new Secrets(store, config),
      log: (m: string) => logs.push(m),
      docker: {
        putArchive: async (_id: string, _path: string, tar: Buffer) => {
          put = tar;
        },
        runOnce: async (_image: string, cmd: string[]) => {
          asked.push(cmd);
          return { code: 1, output: "offline" };
        },
      },
    } as unknown as Ctx;
    await expect(preseedVpn(ctx, "id")).rejects.toThrow(/login for NordVPN is missing/);
    expect(put).toBeUndefined();
    saveLogin("surfshark", { user: "u1", password: "p1" });
    await expect(preseedVpn(ctx, "id")).rejects.toThrow(/login for NordVPN is missing/);
    saveLogin("nordvpn", { user: "fixture-user", password: "fixture-pass" });
    // no new server list is no reason to stop
    await preseedVpn(ctx, "id");
    expect(put?.toString()).toMatch(/run\/secrets\/openvpn_user.*fixture-user.*openvpn_password.*fixture-pass/s);
    expect(asked).toEqual([["update", "-enduser", "-minratio", "0.3", "-providers", "nordvpn"]]);
    expect(logs.join("\n")).toMatch(/no new list from NordVPN/);
    expect(logs.join("\n")).not.toMatch(/fixture/);
  });
});

describe("saving it", () => {
  const desiredOf = () => {
    store.set("panel.draft", { version: 1 });
    const d = new Desired(dir, store);
    d.save({ storage: { media: "/m", downloads: "/m/dl" }, plugins: ["core", "downloads"], mode: "download" });
    return d;
  };
  const other = { vpn: { provider: "surfshark", country: "CH" } };

  it("keeps the login with its provider, and asks for a new one with another provider", () => {
    const d = desiredOf();
    expect(() => d.save({ sources: nord })).toThrow(/user name and password from NordVPN/);
    d.save({ sources: nord }, { vpnLogin: { user: " u ", password: "p", file: "left over" } });
    expect(JSON.parse(store.secret("vpn.json"))).toEqual({ provider: "nordvpn", user: "u", password: "p" });
    expect(d.secretsSet().vpn).toBe("nordvpn");
    // another country with the same login
    d.save({ sources: { vpn: { ...nord.vpn, country: "NL" } } });
    expect(() => d.save({ sources: other })).toThrow(/user name and password from Surfshark/);
    expect(d.current()?.sources.vpn).toEqual({ provider: "nordvpn", country: "NL" });
    // other pages save without it
    expect(d.save({ timezone: "Europe/Zurich" }).valid).toBe(true);
    // without a VPN and back
    d.save({ sources: {} });
    expect(d.save({ sources: nord }).valid).toBe(true);
  });

  it("puts the old login back when loge.yaml cannot be written", () => {
    const d = desiredOf();
    d.save({ sources: nord }, { vpnLogin: { user: "u", password: "p" } });
    // a folder in the way of the atomic writer
    mkdirSync(`${d.path}.tmp`);
    expect(() => d.save({ sources: other }, { vpnLogin: { user: "x", password: "y" } })).toThrow();
    expect(JSON.parse(store.secret("vpn.json")).provider).toBe("nordvpn");
  });

  it("takes no login without a VPN in the sources", () => {
    expect(() => desiredOf().save({ sources: {} }, { vpnLogin: { user: "u", password: "p" } })).toThrow(
      /does not know/,
    );
  });
});

describe("qBittorrent's settings in a new container", () => {
  const written = async (sources: unknown, old: string | null) => {
    let put = "";
    const config = configOf(sources);
    await preseedQbit(
      {
        config,
        secrets: new Secrets(store, config),
        docker: {
          readFile: async () => (old === null ? null : Buffer.from(old)),
          putArchive: async (_id: string, _path: string, tar: Buffer) => {
            put = untarFirst(tar)?.toString() ?? "";
          },
        },
      } as unknown as Ctx,
      "id",
    );
    return put;
  };
  const line = (text: string, key: string) => text.split("\n").filter((l) => l.startsWith(`${key}=`));

  it("bind it to the tunnel before its first start, and let go of it without a VPN", async () => {
    const fresh = await written(nord, null);
    expect(fresh).toMatch(/^\[BitTorrent\]\n/);
    expect(line(fresh, "Session\\Interface")).toEqual(["Session\\Interface=tun0"]);
    expect(line(fresh, "Session\\GlobalMaxRatio")).toEqual(["Session\\GlobalMaxRatio=1"]);
    expect(await written({}, fresh)).not.toMatch(/tun0/);
    expect(await written({}, null)).not.toMatch(/Interface/);
  });

  it("keep what the user set there", async () => {
    const mine = [
      "[BitTorrent]",
      "Session\\GlobalMaxRatio=0.5",
      "Session\\GlobalDLSpeedLimit=2000",
      "Session\\Interface=eth0",
      "[Preferences]",
      "WebUI\\Username=older",
      "[RSS]",
      "AutoDownloader\\x=a=b",
    ].join("\n");
    const direct = await written({}, mine);
    for (const l of ["Session\\GlobalDLSpeedLimit=2000", "Session\\GlobalMaxRatio=0.5", "AutoDownloader\\x=a=b"])
      expect(direct).toContain(l);
    expect(line(direct, "Session\\Interface")).toEqual(["Session\\Interface=eth0"]);
    expect(line(direct, "WebUI\\Username")).toEqual(["WebUI\\Username=admin"]);
    expect(line(await written(nord, mine), "Session\\Interface")).toEqual(["Session\\Interface=tun0"]);
  });
});

describe("what Loge plans", () => {
  const plan = (c: Config) => services(c, new Secrets(store, c));

  it("changes nothing for an install without a VPN", () => {
    const c = configOf({});
    const qb = plan(c).find((s) => s.id === "qbittorrent");
    expect(usesVpn(c)).toBe(false);
    expect(plan(c).some((s) => s.id === "vpn")).toBe(false);
    expect(qb).not.toHaveProperty("via");
    expect(jobs(c).some((j) => j.id === "vpn")).toBe(false);
  });

  it("puts the VPN before qBittorrent, which publishes nothing itself", () => {
    saveLogin("nordvpn", { user: "u", password: "p" });
    const c = configOf(nord);
    const all = plan(c);
    const [vpn, qb] = ["vpn", "qbittorrent"].map((id) => all.find((s) => s.id === id) as Service);
    expect(all.indexOf(vpn as Service)).toBeLessThan(all.indexOf(qb as Service));
    const spec = containerSpec(qb as Service, "h", "vpn-id");
    expect(spec).toMatchObject({ network: "container:vpn-id", aliases: [], ports: {} });
    expect(containerSpec(vpn as Service, "h").aliases).toEqual(["vpn", "qbittorrent"]);
    expect(() => containerSpec(qb as Service, "h")).toThrow(/needs the network of vpn/);
    expect(jobs(c).some((j) => j.id === "vpn")).toBe(true);
  });

  it("makes a new container for a new login, without saying anything about it", () => {
    const c = configOf(nord);
    const hash = () => specHash(plan(c).find((s) => s.id === "vpn") as Service);
    const none = hash();
    saveLogin("nordvpn", { user: "u", password: "p" });
    const first = hash();
    expect(first).not.toBe(none);
    expect(hash()).toBe(first);
    saveLogin("nordvpn", { user: "u", password: "q" });
    expect(hash()).not.toBe(first);
  });

  it("has nothing to do with a debrid account, or with the user's own download apps", () => {
    expect(usesVpn(configOf({ ...nord, debrid: { provider: "one", keyFile: "/k" } }))).toBe(false);
    const adopt = Object.fromEntries(
      ["jellyfin", "sonarr", "radarr", "prowlarr"].map((id) => [id, { container: `my-${id}` }]),
    );
    expect(usesVpn(configOf(nord, { adopt }))).toBe(false);
  });
});

/** A Docker that remembers containers, whether they run, since when and in whose network. */
function fakeDocker() {
  type C = ContainerSummary & { network: string; started: number };
  const containers: C[] = [];
  const calls: string[] = [];
  let n = 0;
  let clock = 0;
  const get = (id: string) => containers.find((c) => c.Id === id);
  const start = (id: string) => {
    const c = get(id);
    if (c) Object.assign(c, { State: "running", started: ++clock });
  };
  const docker = {
    ensureNetwork: async () => {},
    ensureVolume: async () => {},
    hasImage: async () => true,
    listContainers: async () => containers.map((c) => ({ ...c })),
    listVolumes: async () => [],
    create: async (s: ContainerSpec) => {
      const id = `${s.name}-${++n}`;
      containers.push({
        Id: id,
        Names: [`/${s.name}`],
        Labels: s.labels,
        State: "created",
        network: s.network,
        started: 0,
      } as C);
      calls.push(`create ${id} in ${s.network}`);
      return id;
    },
    start: async (id: string) => {
      calls.push(`start ${id}`);
      start(id);
    },
    restart: async (id: string) => {
      calls.push(`restart ${id}`);
      start(id);
    },
    stop: async (id: string) => {
      calls.push(`stop ${id}`);
      const c = get(id);
      if (c) c.State = "exited";
    },
    remove: async (id: string) => {
      calls.push(`remove ${id}`);
      containers.splice(containers.indexOf(get(id) as C), 1);
    },
    inspect: async (id: string) => {
      const c = get(id);
      return (
        c && {
          Id: id,
          State: {
            Running: c.State === "running",
            Status: c.State,
            StartedAt: new Date(c.started * 1000).toISOString(),
          },
          HostConfig: { NetworkMode: c.network },
        }
      );
    },
    logs: async () => "",
  };
  return { docker: docker as unknown as Docker, calls, containers, start };
}

const VPN: Service = {
  id: "vpn",
  plugin: "downloads",
  carries: [{ id: "qb", ports: {} }],
  spec: { image: "example/vpn:1" },
};
const QB: Service = { id: "qb", plugin: "downloads", via: "vpn", spec: { image: "example/qb:1" } };
const DIRECT: Service = { id: "qb", plugin: "downloads", spec: { image: "example/qb:1" } };
const ctxOf = (docker: Docker) => ({ docker, log: () => {} }) as unknown as Ctx;
const ok = async () => {};

describe("a service that lives in the VPN's network", () => {
  const apply = (docker: Docker, wanted: Service[], preseed: (s: Service) => Promise<void> = ok) =>
    reconcile(ctxOf(docker), wanted, preseed);
  const failing = async (s: Service) => {
    if (s.id === "vpn") throw new Error("no login");
  };

  it("starts in it, and a second run changes nothing", async () => {
    const { docker, calls } = fakeDocker();
    await apply(docker, [VPN, QB]);
    expect(calls).toEqual([
      "create loge-vpn-1 in loge",
      "start loge-vpn-1",
      "create loge-qb-2 in container:loge-vpn-1",
      "start loge-qb-2",
    ]);
    calls.length = 0;
    const again = await apply(docker, [VPN, QB]);
    expect(calls).toEqual([]);
    expect(again.results.every((r) => r.status === "ok")).toBe(true);
  });

  it("stops before anything else when the VPN is switched on, and stays stopped when the VPN cannot start", async () => {
    const { docker, calls, containers } = fakeDocker();
    await apply(docker, [DIRECT]);
    calls.length = 0;
    const r = await apply(docker, [VPN, QB], failing);
    expect(calls[0]).toBe("stop loge-qb-1");
    expect(calls).not.toContain("start loge-qb-1");
    expect(containers.find((c) => c.Id === "loge-qb-1")?.State).toBe("exited");
    expect(r.results.map((x) => x.status)).toEqual(["failed", "failed"]);
    expect(r.results[1]?.detail).toMatch(/through the VPN only/);
  });

  it("stops one that keeps crashing, too, and before anything is pulled", async () => {
    const { docker, calls, containers } = fakeDocker();
    await apply(docker, [DIRECT]);
    Object.assign(containers[0] ?? {}, { State: "restarting" });
    calls.length = 0;
    docker.hasImage = async (ref: string) => {
      calls.push(`image ${ref}`);
      throw new Error("offline");
    };
    await apply(docker, [VPN, QB]);
    expect(calls[0]).toBe("stop loge-qb-1");
    expect(calls.some((c) => c.startsWith("start"))).toBe(false);
  });

  it("says what to do on a host without tunnel devices", async () => {
    const { docker } = fakeDocker();
    docker.start = async () => {
      throw new Error('error gathering device information while adding custom device "/dev/net/tun": no such file');
    };
    const r = await apply(docker, [VPN, QB]);
    expect(r.results[0]?.detail).toMatch(/^This host has no tunnel device.*modprobe tun/);
    expect(r.results[1]?.status).toBe("failed");
  });

  it("stops while the VPN gets a new container, and follows it", async () => {
    const { docker, calls, containers } = fakeDocker();
    await apply(docker, [VPN, QB]);
    const next = { ...VPN, spec: { image: "example/vpn:2" } };
    await apply(docker, [next, QB], failing);
    expect(containers.find((c) => c.Id.startsWith("loge-qb"))?.State).toBe("exited");
    calls.length = 0;
    await apply(docker, [next, QB]);
    const vpn = containers.find((c) => c.Id.startsWith("loge-vpn"));
    expect(containers.find((c) => c.Id.startsWith("loge-qb"))).toMatchObject({
      State: "running",
      network: `container:${vpn?.Id}`,
    });
  });

  it("restarts after the VPN's container did: its network was the old one", async () => {
    const { docker, calls, start } = fakeDocker();
    await apply(docker, [VPN, QB]);
    start("loge-vpn-1");
    calls.length = 0;
    const r = await apply(docker, [VPN, QB]);
    expect(calls).toEqual(["restart loge-qb-2"]);
    expect(r.results[1]).toMatchObject({ status: "done", detail: "restarted (the VPN was)" });
  });

  it("gets its own network back once the VPN is switched off", async () => {
    const { docker, calls } = fakeDocker();
    await apply(docker, [VPN, QB]);
    calls.length = 0;
    await apply(docker, [DIRECT]);
    expect(calls[0]).toBe("stop loge-vpn-1");
    expect(calls.at(-2)).toBe("create loge-qb-3 in loge");
    calls.length = 0;
    await apply(docker, [DIRECT]);
    expect(calls).toEqual([]);
  });
});

describe("whether downloads really go through it", () => {
  let page: Server;
  let homeAddress = "192.0.2.1";
  beforeEach(async () => {
    homeAddress = "192.0.2.1";
    page = createServer((_q, r) => r.end(homeAddress)).listen(0, "127.0.0.1");
    await new Promise((r) => page.once("listening", r));
    process.env.LOGE_ADDRESS_URL = `http://127.0.0.1:${(page.address() as AddressInfo).port}/`;
  });
  afterEach(async () => {
    delete process.env.LOGE_ADDRESS_URL;
    await new Promise((r) => page.close(r));
  });

  /** `from`: the address qBittorrent's container has outside, with the tunnel up or down. */
  async function install(from: (up: boolean) => string | undefined, log = "") {
    const f = fakeDocker();
    const config = configOf(nord);
    await reconcile(ctxOf(f.docker), [VPN, { ...QB, id: "qbittorrent" }], ok);
    const [vpn, qb] = f.containers.map((c) => c.Id) as [string, string];
    let up = true;
    Object.assign(f.docker, {
      logs: async () => log,
      exec: async (id: string, cmd: string[]) => {
        if (id === vpn) {
          const set = /"status":"(\w+)"/.exec(cmd.join(" "))?.[1];
          if (set) up = set === "running";
          return { code: 0, output: JSON.stringify(set ? { outcome: set } : { status: up ? "running" : "stopped" }) };
        }
        if (f.containers.find((c) => c.Id === qb)?.State !== "running") return { code: 1, output: "" };
        const seen = from(up);
        return seen ? { code: 0, output: seen } : { code: 28, output: "timed out" };
      },
    });
    f.calls.length = 0;
    const ctx = {
      config,
      store,
      docker: f.docker,
      secrets: new Secrets(store, config),
      log: () => {},
      container: (id: string) => ({ vpn, qbittorrent: qb })[id],
    } as unknown as Ctx;
    return { ...f, ctx, vpn, qb, isUp: () => up };
  }
  const good = (up: boolean) => (up ? "198.51.100.7" : undefined);

  it("is fine with another address than the user's own", async () => {
    const { ctx, calls } = await install(good);
    expect(await throughVpn(ctx, 0)).toMatchObject({ status: "ok", detail: expect.stringContaining("NordVPN") });
    expect(calls).toEqual([]);
  });

  it("stops qBittorrent when the internet sees the user's own address", async () => {
    const { ctx, calls, qb } = await install(() => homeAddress);
    await expect(throughVpn(ctx, 0)).rejects.toThrow(/your own address although the VPN is on/);
    expect(calls).toEqual([`stop ${qb}`]);
  });

  it("claims nothing when the user's own address is unknown", async () => {
    const { ctx } = await install(good);
    homeAddress = "<html>busy</html>";
    await expect(throughVpn(ctx, 0)).rejects.toThrow(/cannot tell/);
  });

  it("says why there is no connection", async () => {
    const { ctx } = await install(() => undefined, "ERROR [openvpn] AUTH: Received control message: AUTH_FAILED");
    await expect(throughVpn(ctx, 0)).rejects.toThrow(/NordVPN does not accept the login.*Nothing is downloaded until/);
    expect(vpnProblem("no server found: for VPN openvpn; country x", "NordVPN")).toMatch(/Pick another one/);
    expect(vpnProblem("TUN device is not available: open /dev/net/tun", "NordVPN")).toMatch(/kernel module/);
    expect(vpnProblem("", "NordVPN")).toMatch(/does not answer/);
  });

  it("final test: takes the VPN down, finds nothing gets out, and brings it up again", async () => {
    const { ctx, isUp, calls } = await install(good);
    expect(await vpnProbe(ctx, () => {}, 0)).toMatchObject({ ok: true });
    expect(isUp()).toBe(true);
    expect(calls).toEqual([]);
  });

  it("final test: a connection next to the VPN stops qBittorrent, and the job leaves it stopped", async () => {
    let hole = true;
    const { ctx, isUp, containers, qb, docker } = await install((up) => (up || hole ? "198.51.100.7" : undefined));
    expect(await vpnProbe(ctx, () => {}, 0)).toMatchObject({ ok: false, detail: expect.stringMatching(/stopped/) });
    expect(isUp()).toBe(true);
    expect(containers.find((c) => c.Id === qb)?.State).toBe("exited");
    await expect(vpnJob(ctx)).rejects.toThrow(/Run the final test again/);
    expect(containers.find((c) => c.Id === qb)?.State).toBe("exited");
    // Apply starts it, the hole is gone, the test passes: the job looks after it again
    hole = false;
    await docker.start(qb);
    expect(await vpnProbe(ctx, () => {}, 0)).toMatchObject({ ok: true });
    await docker.stop(qb);
    expect(await vpnJob(ctx)).toMatchObject({ status: "done" });
  });

  it("job: connects qBittorrent again after the VPN's container was restarted, or after a reboot", async () => {
    const { ctx, calls, start, vpn, qb, docker } = await install(good);
    expect(await vpnJob(ctx)).toMatchObject({ status: "ok" });
    expect(calls).toEqual([]);
    start(vpn);
    expect(await vpnJob(ctx)).toMatchObject({ status: "done" });
    expect(calls).toEqual([`restart ${qb}`]);
    await docker.stop(qb);
    await docker.stop(vpn);
    calls.length = 0;
    expect(await vpnJob(ctx)).toMatchObject({ status: "done" });
    expect(calls).toEqual([`start ${vpn}`, `restart ${qb}`]);
  });

  it("job: brings up a VPN that a cut-off final test left down", async () => {
    const { ctx, isUp, docker, vpn } = await install(good);
    await docker.exec(vpn, ["wget", '--body-data={"status":"stopped"}']);
    expect(isUp()).toBe(false);
    expect(await vpnJob(ctx)).toMatchObject({ status: "ok" });
    expect(isUp()).toBe(true);
  });

  it("job: a qBittorrent outside the VPN's network is stopped", async () => {
    const { ctx, calls, containers, qb } = await install(good);
    Object.assign(containers.find((c) => c.Id === qb) ?? {}, { network: "loge" });
    await expect(vpnJob(ctx)).rejects.toThrow(/not connected to the VPN/);
    expect(calls).toEqual([`stop ${qb}`]);
  });
});
