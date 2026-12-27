import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FAKE_NAME, type Fake, startFake } from "../scripts/fake-tailscaled.ts";
import { parseConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import { type Docker, DockerError } from "../src/docker.ts";
import { activePlugins, steps } from "../src/plugins/index.ts";
import { entries, releaseServe, tailnetUrls } from "../src/plugins/tailnet.ts";
import { Store } from "../src/secrets.ts";
import {
  certificate,
  detect,
  directApi,
  type Entry,
  HELPER_SCRIPT,
  helperApi,
  type LocalApi,
  NoTailscale,
  OWNED_KEY,
  type Owned,
  panelTarget,
  plan,
  publish,
  readStatus,
  type ServeConfig,
  socketRequest,
} from "../src/tailscale.ts";

const N = FAKE_NAME;
const raw = {
  version: 1,
  storage: { media: "/m", downloads: "/m/dl" },
  admin: { passwordFile: "/x" },
  mode: "download",
  plugins: ["core", "requests"],
};
const tsCfg = (extra: Record<string, unknown> = {}) => parseConfig({ ...raw, access: { mode: "tailscale", ...extra } });

const running = {
  BackendState: "Running",
  Self: { DNSName: `${N}.` },
  CertDomains: [N],
  CurrentTailnet: { MagicDNSEnabled: true },
};

describe("Tailscale status", () => {
  it("is usable when running with MagicDNS and HTTPS certificates", () => {
    expect(readStatus(running)).toEqual({ ok: true, name: N, tailnet: undefined, version: undefined });
  });

  it("says what to do when it is not", () => {
    const why = (s: object) => {
      const u = readStatus({ ...running, ...s });
      return u.ok ? "" : u.reason;
    };
    expect(why({ BackendState: "NeedsLogin" })).toMatch(/not logged in.*tailscale up/);
    expect(why({ BackendState: "Stopped" })).toMatch(/not running \(Stopped\)/);
    expect(why({ CurrentTailnet: { MagicDNSEnabled: false } })).toMatch(/MagicDNS is off.*admin\/dns/);
    expect(why({ Self: {} })).toMatch(/MagicDNS is off/);
    expect(why({ CertDomains: null })).toMatch(/HTTPS certificates are off.*admin\/dns/);
  });
});

const want: Entry[] = [
  { key: "jellyfin", title: "Jellyfin", port: 443, target: "http://127.0.0.1:8096" },
  { key: "panel", title: "Loge panel", port: 9443, target: "http://127.0.0.1:8080" },
];
const userOwn: ServeConfig = {
  TCP: { "8000": { HTTPS: true } },
  Web: { [`${N}:8000`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } },
  AllowFunnel: { [`${N}:8000`]: true },
  Services: { "svc:x": {} },
};

describe("Serve config merge", () => {
  it("adds Loge's entries and keeps everything else", () => {
    const p = plan(userOwn, N, want);
    expect(p.conflicts).toEqual([]);
    expect(p.added).toEqual([`https://${N} → http://127.0.0.1:8096`, `https://${N}:9443 → http://127.0.0.1:8080`]);
    expect(p.next.TCP).toEqual({ "8000": { HTTPS: true }, "443": { HTTPS: true }, "9443": { HTTPS: true } });
    expect(p.next.Web?.[`${N}:443`]).toEqual({ Handlers: { "/": { Proxy: "http://127.0.0.1:8096" } } });
    expect(p.next.Web?.[`${N}:8000`]).toEqual(userOwn.Web?.[`${N}:8000`]);
    expect(p.next.AllowFunnel).toEqual(userOwn.AllowFunnel);
    expect(p.next.Services).toEqual(userOwn.Services);
    expect(p.owned).toEqual({ name: N, entries: { "443": "http://127.0.0.1:8096", "9443": "http://127.0.0.1:8080" } });
    // never Funnel for Loge's own entries
    expect(Object.keys(p.next.AllowFunnel as object)).toEqual([`${N}:8000`]);
  });

  it("changes nothing the second time, and starts from an empty (null) config", () => {
    const first = plan(null, N, want);
    const again = plan(first.next, N, want, first.owned);
    expect(again.added).toEqual([]);
    expect(again.removed).toEqual([]);
    expect(again.next).toEqual(first.next);
    // even without its notes (a restored state.json) Loge recognises its own entries
    expect(plan(first.next, N, want).added).toEqual([]);
  });

  it("leaves a port alone that serves something else", () => {
    const p = plan(userOwn, N, [
      { key: "seerr", title: "Requests (Seerr)", port: 8000, target: "http://127.0.0.1:5055" },
    ]);
    expect(p.added).toEqual([]);
    expect(p.conflicts[0]).toMatch(/Requests \(Seerr\): port 8000 on Tailscale is already used.*pick another port/);
    expect(p.next).toEqual(userOwn);
    const fwd = plan({ TCP: { "443": { TCPForward: "127.0.0.1:22" } } }, N, want);
    expect(fwd.conflicts[0]).toMatch(/Jellyfin: port 443.*TCP forward/);
    expect(fwd.next.TCP?.["443"]).toEqual({ TCPForward: "127.0.0.1:22" });
  });

  it("removes only its own entries again, and only while they are as Loge wrote them", () => {
    const on = plan(userOwn, N, want);
    const off = plan(on.next, N, [], on.owned);
    expect(off.removed).toHaveLength(2);
    expect(off.next).toEqual(userOwn);
    expect(off.owned).toBeUndefined();
    // the user pointed Loge's panel entry elsewhere by hand: it is theirs now
    const edited = structuredClone(on.next);
    (edited.Web as NonNullable<ServeConfig["Web"]>)[`${N}:9443`] = {
      Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } },
    };
    const off2 = plan(edited, N, [], on.owned);
    expect(off2.removed).toEqual([`https://${N} → http://127.0.0.1:8096`]);
    expect(off2.next.Web?.[`${N}:9443`]).toBeDefined();
    expect(off2.next.TCP?.["9443"]).toEqual({ HTTPS: true });
  });

  it("follows a new target, a renamed machine, and keeps ports it cannot judge", () => {
    const on = plan(null, N, want);
    const moved = plan(
      on.next,
      N,
      [{ ...(want[0] as Entry), target: "http://127.0.0.1:18096" }, want[1] as Entry],
      on.owned,
    );
    expect(moved.removed).toEqual([`https://${N} → http://127.0.0.1:8096`]);
    expect(moved.added).toEqual([`https://${N} → http://127.0.0.1:18096`]);
    const renamed = plan(on.next, "box.tail1234.ts.net", want, on.owned);
    expect(Object.keys(renamed.next.Web ?? {})).toEqual(["box.tail1234.ts.net:443", "box.tail1234.ts.net:9443"]);
    // a CLI run does not know the panel's port: its entry stays as it is and stays Loge's
    const cli = plan(on.next, N, [want[0] as Entry], on.owned, [9443]);
    expect(cli.removed).toEqual([]);
    expect(cli.owned?.entries["9443"]).toBe("http://127.0.0.1:8080");
  });
});

/** A LocalAPI from a list of answers; records the requests. */
function scripted(answers: { status: number; body?: string; headers?: Record<string, string> }[]) {
  const reqs: Parameters<LocalApi>[0][] = [];
  const api: LocalApi = async (req) => {
    reqs.push(req);
    const a = answers.shift();
    if (!a) throw new Error(`unexpected ${req.method} ${req.path}`);
    return { status: a.status, body: a.body ?? "", headers: a.headers ?? {} };
  };
  return { api, reqs };
}

describe("writing the Serve config", () => {
  it("sends If-Match and reads again when the config changed meanwhile", async () => {
    const { api, reqs } = scripted([
      { status: 200, body: "null", headers: { etag: "a" } },
      { status: 412 },
      { status: 200, body: JSON.stringify(userOwn), headers: { Etag: "b" } },
      { status: 200 },
    ]);
    const p = await publish(api, N, want);
    expect(reqs.map((r) => `${r.method} ${r.headers?.["If-Match"] ?? ""}`)).toEqual([
      "GET ",
      "POST a",
      "GET ",
      "POST b",
    ]);
    expect(JSON.parse(reqs[3]?.body ?? "{}").Web[`${N}:8000`]).toBeDefined();
    expect(p.added).toHaveLength(2);
  });

  it("does not write when nothing changes", async () => {
    const on = plan(null, N, want);
    const { api, reqs } = scripted([{ status: 200, body: JSON.stringify(on.next), headers: { etag: "x" } }]);
    await publish(api, N, want, on.owned);
    expect(reqs).toHaveLength(1);
  });

  it("explains a refusal for lack of permission, and an old Tailscale", async () => {
    await expect(publish(scripted([{ status: 200, body: "{}" }, { status: 403 }]).api, N, want)).rejects.toThrow(
      /must run as root.*rootless/,
    );
    await expect(publish(scripted([{ status: 404 }]).api, N, want)).rejects.toThrow(/too old for Serve/);
  });
});

describe("the LocalAPI socket", () => {
  let dir: string;
  let fake: Fake;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "loge-ts-"));
    fake = await startFake(dir);
  });
  afterEach(() => fake.close());

  it("talks to tailscaled with its Host header and reads the certificate's end date", async () => {
    const api = directApi(fake.socket);
    const r = await api({ method: "GET", path: "/localapi/v0/status" });
    expect(r.status).toBe(200);
    expect(readStatus(JSON.parse(r.body))).toMatchObject({ ok: true, name: N });
    expect((await certificate(api, N)).toISOString().slice(0, 10)).toBe("2036-11-11");
    await expect(certificate(api, "other.ts.net")).rejects.toThrow(/no HTTPS certificate for other.ts.net: TLS/);
  });

  it("runs the helper's script with plain node (what the helper container does)", async () => {
    const { stdout } = await promisify(execFile)(process.execPath, ["-e", HELPER_SCRIPT], {
      env: { LOGE_SOCKET: fake.socket, LOGE_REQ: JSON.stringify({ method: "GET", path: "/localapi/v0/serve-config" }) },
      encoding: "utf8",
    });
    const r = JSON.parse(stdout);
    expect(r.status).toBe(200);
    expect(r.body).toBe("null");
    expect(r.headers.etag).toMatch(/^[0-9a-f]{64}$/);
  });

  it("tells a missing socket from other trouble", async () => {
    await expect(directApi(join(dir, "nope.sock"))({ method: "GET", path: "/" })).rejects.toBeInstanceOf(NoTailscale);
    // a server that is not tailscaled (wrong Host check, other answers) is an answer, not "no Tailscale"
    const other = http.createServer((_q, s) => s.end("hello"));
    const sock = join(dir, "other.sock");
    await new Promise<void>((r) => other.listen(sock, r));
    const r = await socketRequest(http, sock, { method: "GET", path: "/localapi/v0/status" });
    expect(r).toMatchObject({ status: 200, body: "hello" });
    await new Promise((r2) => other.close(r2));
  });

  it("publishes, recognises its entries and removes them again in Apply", async () => {
    writeFileSync(join(dir, "serve.json"), JSON.stringify(userOwn));
    const store = new Store(mkdtempSync(join(tmpdir(), "loge-ts-data-")));
    const run = async (c: ReturnType<typeof tsCfg>) => {
      const ctx = {
        config: c,
        store,
        secrets: new Secrets(store, c),
        docker: {} as Docker,
        log: () => {},
      } as unknown as Ctx;
      const s = steps(c).filter((x) => x.service === "tailscale");
      expect(s).toHaveLength(1);
      return (s[0] as (typeof s)[0]).run(ctx);
    };
    const c = tsCfg({ tailscale: { socket: fake.socket } });
    const first = await run(c);
    expect(first.status).toBe("done");
    // through Caddy's listeners for Serve (the test runs outside a container, so the panel is reached directly)
    expect(first.detail).toContain(`added https://${N} → http://127.0.0.1:48096`);
    expect(first.detail).toContain(`added https://${N}:8443 → http://127.0.0.1:45055`);
    expect(first.detail).toContain(`added https://${N}:9443 → http://127.0.0.1:8080`);
    expect(first.detail).toContain("certificate valid until 2036-11-11");
    const again = await run(c);
    expect(again.status).toBe("ok");
    expect(fake.writes).toBe(1);
    expect(store.get<Owned>(OWNED_KEY)?.name).toBe(N);

    // something else has the port Serve would send Jellyfin's visitors to: that entry goes until the port is Loge's again
    store.set("front.leftOut", [48096]);
    expect((await run(c)).detail).toContain(`removed https://${N} → http://127.0.0.1:48096`);
    expect(readFileSync(join(dir, "serve.json"), "utf8")).not.toContain("127.0.0.1:48096");
    store.set("front.leftOut", undefined);
    expect((await run(c)).detail).toContain(`added https://${N} → http://127.0.0.1:48096`);

    // back to LAN, settings kept: Loge's entries go, the user's stay
    const lan = parseConfig({ ...raw, access: { mode: "lan", tailscale: { socket: fake.socket } } });
    expect((await run(lan)).status).toBe("done");
    expect(JSON.parse(readFileSync(join(dir, "serve.json"), "utf8"))).toEqual(userOwn);
    expect(store.get(OWNED_KEY)).toBeUndefined();
    expect((await run(lan)).detail).toBe("nothing of Loge's in Tailscale Serve");
  });

  it("removes Loge's entries before a run once the tailscale section is gone from loge.yaml", async () => {
    writeFileSync(join(dir, "serve.json"), JSON.stringify(userOwn));
    const store = new Store(mkdtempSync(join(tmpdir(), "loge-ts-data-")));
    const c = tsCfg({ tailscale: { socket: fake.socket } });
    const ctx = { config: c, store, secrets: new Secrets(store, c), docker: {} as Docker, log: () => {} };
    const serve = steps(c).find((x) => x.service === "tailscale");
    expect((await serve?.run(ctx as unknown as Ctx))?.status).toBe("done");
    expect(store.get<Owned>(OWNED_KEY)?.socket).toBe(fake.socket);

    // deleted by hand: no plugin, no step of its own; the socket comes from state.json
    const bare = parseConfig(raw);
    expect(activePlugins(bare).map((p) => p.id)).not.toContain("tailnet");
    const r = await releaseServe({} as Docker, store, bare);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ service: "tailscale", step: "remove serve entries", status: "done" });
    expect(r[0]?.detail).toContain(`removed https://${N} → `);
    expect(JSON.parse(readFileSync(join(dir, "serve.json"), "utf8"))).toEqual(userOwn);
    expect(store.get(OWNED_KEY)).toBeUndefined();
    const writes = fake.writes;
    expect(await releaseServe({} as Docker, store, bare)).toEqual([]);
    expect(fake.writes).toBe(writes);

    // an entry the user changed since stays
    const theirs: ServeConfig = {
      TCP: { "443": { HTTPS: true } },
      Web: { [`${N}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } },
    };
    writeFileSync(join(dir, "serve.json"), JSON.stringify(theirs));
    store.set(OWNED_KEY, { name: N, entries: { "443": "http://127.0.0.1:48096" }, socket: fake.socket });
    expect((await releaseServe({} as Docker, store, bare))[0]?.detail).toBe("Loge's entries were already gone");
    expect(JSON.parse(readFileSync(join(dir, "serve.json"), "utf8"))).toEqual(theirs);

    // the plugin still active (mode lan, settings kept): its own step does it, not releaseServe
    store.set(OWNED_KEY, { name: N, entries: { "443": "http://127.0.0.1:48096" } });
    expect(
      await releaseServe({} as Docker, store, parseConfig({ ...raw, access: { mode: "lan", tailscale: {} } })),
    ).toEqual([]);
  });

  it("fails Apply with the sentence from the status", async () => {
    writeFileSync(join(dir, "status.json"), JSON.stringify({ CertDomains: [] }));
    const store = new Store(mkdtempSync(join(tmpdir(), "loge-ts-data-")));
    const c = tsCfg({ tailscale: { socket: fake.socket } });
    const step = steps(c).find((x) => x.service === "tailscale");
    const ctx = {
      config: c,
      store,
      secrets: new Secrets(store, c),
      docker: {} as Docker,
      log: () => {},
    } as unknown as Ctx;
    await expect(step?.run(ctx)).rejects.toThrow(/HTTPS certificates are off/);
    expect(fake.writes).toBe(0);
    const gone = tsCfg({ tailscale: { socket: join(dir, "none", "tailscaled.sock") } });
    await expect(
      steps(gone)
        .find((x) => x.service === "tailscale")
        ?.run({ ...ctx, config: gone }),
    ).rejects.toThrow(/no Tailscale socket at .*is Tailscale installed and running/);
    expect(existsSync(join(dir, "none"))).toBe(false);
  });
});

describe("the helper container", () => {
  it("mounts the socket's folder read-only without creating it, with no network", async () => {
    let body: Record<string, unknown> = {};
    const docker = {
      call: async (_m: string, _p: string, b: Record<string, unknown>) => {
        body = b;
        throw new DockerError(
          400,
          'invalid mount config for type "bind": bind source path does not exist: /run/tailscale',
        );
      },
    } as unknown as Docker;
    await expect(
      helperApi(docker, "sha256:abc", "/run/tailscale/tailscaled.sock")({ method: "GET", path: "/" }),
    ).rejects.toBeInstanceOf(NoTailscale);
    expect(body.Image).toBe("sha256:abc");
    expect(body.HostConfig).toEqual({
      NetworkMode: "none",
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
      Mounts: [{ Type: "bind", Source: "/run/tailscale", Target: "/ts", ReadOnly: true }],
    });
    expect(body.Env).toContain("LOGE_SOCKET=/ts/tailscaled.sock");
    expect((body.Labels as Record<string, string>)["loge.helper"]).toBe("true");
  });

  it("finds the panel's host port", () => {
    expect(panelTarget([{ HostIp: "0.0.0.0", HostPort: "8080" }])).toBe("http://127.0.0.1:8080");
    expect(panelTarget([{ HostIp: "192.168.1.5", HostPort: "18080" }])).toBe("http://192.168.1.5:18080");
    expect(panelTarget([{ HostIp: "::1", HostPort: "8080" }])).toBe("http://[::1]:8080");
    expect(panelTarget(undefined)).toBeUndefined();
  });
});

describe("finding Tailscale", () => {
  const none: (s: string) => Promise<LocalApi> = async (s) => async () => {
    throw new NoTailscale(`no Tailscale socket at ${s}`);
  };
  const dockerWith = (c?: { NetworkMode: string; env?: string[]; mounts?: object[] }) =>
    ({
      listContainers: async () =>
        c ? [{ Id: "t1", Names: ["/ts"], Image: "tailscale/tailscale:latest", State: "running", Labels: {} }] : [],
      call: async () => ({
        Name: "/ts",
        Config: { Env: c?.env ?? [] },
        HostConfig: { NetworkMode: c?.NetworkMode },
        Mounts: c?.mounts ?? [],
      }),
    }) as unknown as Docker;

  it("reports nothing when there is no Tailscale", async () => {
    expect(await detect(dockerWith(), undefined, none)).toEqual({
      found: false,
      ok: false,
      reason: "no Tailscale on this host",
    });
  });

  it("explains a Tailscale container it cannot use", async () => {
    const own = await detect(dockerWith({ NetworkMode: "bridge" }), undefined, none);
    expect(own).toMatchObject({ found: true, ok: false, via: "container ts" });
    expect(own.reason).toMatch(/own network.*--network host/);
    const hidden = await detect(dockerWith({ NetworkMode: "host" }), undefined, none);
    expect(hidden.reason).toMatch(/socket is not in a folder from the host/);
  });

  it("uses a host-network Tailscale container through its socket folder", async () => {
    const tried: string[] = [];
    const api = async (s: string): Promise<LocalApi> => {
      tried.push(s);
      if (!s.startsWith("/srv")) return none(s).then((f) => f);
      return async () => ({ status: 200, headers: {}, body: JSON.stringify(running) });
    };
    const docker = dockerWith({
      NetworkMode: "host",
      env: ["TS_SOCKET=/var/run/tailscale/tailscaled.sock"],
      mounts: [{ Type: "bind", Source: "/srv/ts/run", Destination: "/var/run/tailscale" }],
    });
    expect(await detect(docker, undefined, api)).toEqual({
      found: true,
      ok: true,
      name: N,
      socket: "/srv/ts/run/tailscaled.sock",
      via: "container ts",
    });
    expect(tried).toEqual(["/run/tailscale/tailscaled.sock", "/srv/ts/run/tailscaled.sock"]);
  });
});

describe("access mode tailscale in loge.yaml", () => {
  it("fills its defaults and refuses two services on one port", () => {
    expect(tsCfg().access.tailscale).toEqual({
      socket: "/run/tailscale/tailscaled.sock",
      ports: { jellyfin: 443, seerr: 8443, panel: 9443, audiobooks: 10443 },
    });
    expect(() => tsCfg({ tailscale: { ports: { seerr: 443 } } })).toThrow(/each service needs its own port/);
    expect(() => tsCfg({ tailscale: { socket: "/run/docker" } })).toThrow(/socket/);
  });

  it("is a plugin only while the mode or its settings are there", () => {
    expect(activePlugins(parseConfig(raw)).map((p) => p.id)).not.toContain("tailnet");
    expect(steps(tsCfg()).map((s) => `${s.service} ${s.step}`)).toContain("tailscale serve");
    const lan = parseConfig({ ...raw, access: { mode: "lan", tailscale: {} } });
    expect(steps(lan).map((s) => `${s.service} ${s.step}`)).toContain("tailscale remove serve entries");
  });

  it("puts each site on its service's host port, and gives the URLs Loge owns", () => {
    const c = tsCfg();
    const hosts = activePlugins(c).flatMap((p) => p.hosts ?? []);
    const svcs = [
      { id: "jellyfin", plugin: "core", port: 8096, hostPort: 8096, spec: { image: "x" } },
      { id: "seerr", plugin: "requests", port: 5055, hostPort: 5055, spec: { image: "x" } },
    ];
    expect(entries(c, hosts, svcs, undefined).map((e) => `${e.port} ${e.target}`)).toEqual([
      "443 http://127.0.0.1:8096",
      "8443 http://127.0.0.1:5055",
    ]);
    const owned = plan(null, N, entries(c, hosts, svcs, "http://127.0.0.1:8080")).owned;
    expect(tailnetUrls(c, hosts, owned)).toEqual({
      jellyfin: `https://${N}`,
      seerr: `https://${N}:8443`,
      panel: `https://${N}:9443`,
    });
    expect(tailnetUrls(parseConfig(raw), hosts, owned)).toEqual({});
  });
});
