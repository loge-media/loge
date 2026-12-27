// Tailnet visitors count as away from home for Jellyfin: Caddy's listeners for Tailscale Serve, what Jellyfin is told
// about proxies and local networks, the list of LAN addresses that count as remote, and "Open" on the tailnet name.
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { type Config, isAddress, parseConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { TAILNET_PORTS } from "../src/front.ts";
import { createApp } from "../src/panel/server.ts";
import { pluginHosts, services, steps } from "../src/plugins/index.ts";
import { entries } from "../src/plugins/tailnet.ts";
import { Store } from "../src/secrets.ts";
import { OWNED_KEY, plan } from "../src/tailscale.ts";
import { clientAddresses, networkSettings } from "../src/wire/jellyfin.ts";

process.env.NODE_ENV = "production";

const dir = mkdtempSync(join(tmpdir(), "loge-tailnet-"));
const N = "loge-test.tail1234.ts.net";
const raw = {
  version: 1,
  storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
  mode: "hybrid",
  plugins: ["core", "downloads", "streaming", "requests", "subtitles", "audiobooks"],
  sources: { debrid: { provider: "example", keyFile: join(dir, "debrid.key") } },
  admin: { user: "admin" },
};
writeFileSync(join(dir, "debrid.key"), "k\n");
const lan = parseConfig(raw);
const ts = parseConfig({ ...raw, access: { mode: "tailscale" } });
const svc = (c: Config) => services(c, new Secrets(new Store(dir), c));
const caddy = (c: Config) => svc(c).find((s) => s.id === "caddy");
const file = (c: Config) => caddy(c)?.spec.env?.CADDYFILE ?? "";
/** One site block of a Caddyfile by its address line. */
const site = (f: string, address: string) => f.split(/\n\n/).find((b) => b.startsWith(`${address} {`)) ?? "";

const { player: _player, ...withoutPlayer } = TAILNET_PORTS;

describe("Caddy's listeners for Tailscale Serve", () => {
  it("exist only in mode tailscale, published on the host's loopback only", () => {
    expect(Object.keys(caddy(lan)?.ports ?? {}).filter((p) => p.startsWith("127."))).toEqual([]);
    expect(file(lan)).not.toContain("trusted_proxies");
    const ports = caddy(ts)?.ports ?? {};
    // the player's listener only with the player on (test/player-plugin.test.ts)
    for (const p of Object.values(withoutPlayer)) {
      expect(ports[`127.0.0.1:${p}`]).toBe(`${p}/tcp`);
      // never on every address of the host: a LAN client must not reach the listener that believes Serve's headers
      expect(ports[String(p)]).toBeUndefined();
      expect(ports[`0.0.0.0:${p}`]).toBeUndefined();
    }
    // the LAN ports stay as they are
    expect(ports).toMatchObject({
      "0.0.0.0:8096": "8096/tcp",
      "0.0.0.0:7878": "7878/tcp",
      "0.0.0.0:13378": "13378/tcp",
    });
  });

  it("believe the forwarded headers of the loge network's gateway only, read strictly", () => {
    const f = file(ts);
    for (const p of Object.values(withoutPlayer))
      expect(f).toContain(
        `\tservers :${p} {\n\t\ttrusted_proxies static {$LOGE_GATEWAY}\n\t\ttrusted_proxies_strict\n\t}`,
      );
    // no other listener has a trusted proxy
    expect(f.match(/trusted_proxies static/g)).toHaveLength(4);
    expect(f).not.toMatch(/servers :(8096|5055|7878|8080) /);
    // Caddy's start command finds the gateway (its default route) and never leaves the variable empty
    const cmd = caddy(ts)?.spec.cmd?.[0] ?? "";
    expect(cmd).toContain(`g="$(ip -4 route show default 2>/dev/null | awk '{ print $3; exit }')"`);
    expect(cmd).toMatch(/export LOGE_GATEWAY="\$\{g:-127\.0\.0\.1\}"/);
    expect(caddy(lan)?.spec.cmd?.[0]).not.toContain("LOGE_GATEWAY");
  });

  it("pass Serve's word about the visitor on, and only there", () => {
    const f = file(ts);
    const jf = site(f, `http://:${TAILNET_PORTS.jellyfin}`);
    // the visitor's tailnet address as the one X-Forwarded-For entry, for Jellyfin and for the sign-in page's panel
    expect(jf.match(/header_up X-Forwarded-For \{client_ip\}/g)).toHaveLength(2);
    expect(jf).toContain("reverse_proxy jellyfin:8096 {");
    expect(jf).toContain("header_up X-Loge-Service jellyfin");
    // the identity headers pass for Serve; from any other peer on that listener they are dropped
    expect(jf).not.toContain("header_up -Tailscale-User-Login");
    expect(jf).toContain("@other not remote_ip {$LOGE_GATEWAY}");
    expect(jf).toContain("request_header @other -Tailscale-User-Login");
    // the panel's cookie still never reaches Jellyfin
    expect(jf).toContain('header_up Cookie "(^|;\\s*)better-auth\\.[A-Za-z_]+=[^;]*" ""');
    // the panel on its listener: its own cookie passes
    const panel = site(f, `http://:${TAILNET_PORTS.panel}`);
    expect(panel).toContain("reverse_proxy loge-panel:8080 {\n\t\theader_up X-Forwarded-For {client_ip}\n\t}");
    expect(panel).not.toContain("header_up Cookie");
    // every LAN listener of the same file ignores what a client says about itself
    for (const port of [8096, 5055, 7878, 6500, 3000, 13378]) {
      const b = site(f, `http://:${port}`);
      expect(b, String(port)).toContain("header_up X-Forwarded-For {remote_host}");
      expect(b, String(port)).toContain("header_up -Tailscale-User-Login");
      expect(b, String(port)).not.toContain("{client_ip}");
    }
    // the *arr apps and the download client have no name on the tailnet, so no listener for Serve
    expect(f.match(/^http:\/\/:4\d{4} \{$/gm)).toHaveLength(4);
  });

  it("are where Serve's entries point, the panel's too", () => {
    const want = entries(ts, pluginHosts(ts), svc(ts), `http://127.0.0.1:${TAILNET_PORTS.panel}`);
    expect(want.map((e) => `${e.key} ${e.port} ${e.target}`)).toEqual([
      "jellyfin 443 http://127.0.0.1:48096",
      "seerr 8443 http://127.0.0.1:45055",
      "audiobooks 10443 http://127.0.0.1:43378",
      "panel 9443 http://127.0.0.1:48080",
    ]);
    // an install from 0.2.1 has Serve on the LAN ports: the entries follow to the new targets, nothing else changes
    const before = plan(
      null,
      N,
      [
        { key: "jellyfin", title: "Jellyfin", port: 443, target: "http://127.0.0.1:8096" },
        { key: "panel", title: "Loge panel", port: 9443, target: "http://127.0.0.1:8080" },
      ],
      undefined,
    );
    const after = plan(before.next, N, want, before.owned);
    expect(after.conflicts).toEqual([]);
    expect(JSON.stringify(after.next)).toContain("http://127.0.0.1:48096");
    expect(JSON.stringify(after.next)).not.toContain("http://127.0.0.1:8096");
    const again = plan(after.next, N, want, after.owned);
    expect([...again.added, ...again.removed]).toEqual([]);
  });

  it("keep Caddy running in mode tailscale even when it fronts no service (the panel's listener)", () => {
    // the user's own Jellyfin, nothing else: no service of Loge's has a port for Caddy to serve
    const adopted = parseConfig({
      version: 1,
      storage: raw.storage,
      mode: "streaming",
      plugins: ["core"],
      content: [],
      adopt: { jellyfin: { container: "media-box" } },
      access: { mode: "tailscale" },
    });
    expect(svc(adopted).map((s) => s.id)).toEqual(["caddy"]);
    expect(Object.keys(caddy(adopted)?.ports ?? {})).toContain(`127.0.0.1:${TAILNET_PORTS.panel}`);
  });
});

describe("addresses that count as remote", () => {
  it("are an optional list of addresses and networks, empty by default", () => {
    expect(lan.access.remote).toEqual([]);
    expect(
      parseConfig({ ...raw, access: { remote: ["192.168.20.10", "192.168.7.0/24", "fd00::1"] } }).access.remote,
    ).toEqual(["192.168.20.10", "192.168.7.0/24", "fd00::1"]);
    for (const good of ["192.168.20.10", "10.0.0.0/8", "fd7a:115c:a1e0::/48", "::1/128"])
      expect(isAddress(good), good).toBe(true);
    for (const bad of [
      "",
      "router",
      "192.168.20",
      "192.168.20.10/33",
      "192.168.20.10/",
      "192.168.20.10/8/8",
      "!192.168.20.10",
      "1.2.3.4, 5.6.7.8",
    ]) {
      expect(isAddress(bad), bad).toBe(false);
      expect(() => parseConfig({ ...raw, access: { remote: [bad] } })).toThrow(/access\.remote/);
    }
  });

  it("become exceptions in Jellyfin's local networks, next to the proxy it believes", () => {
    expect(networkSettings(["172.18.0.0/16"], [])).toEqual({
      KnownProxies: ["172.18.0.0/16"],
      // written out: tailnet addresses (100.64.0.0/10, Tailscale's IPv6 range) are in none of them, so remote
      LocalNetworkSubnets: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"],
      EnableRemoteAccess: true,
    });
    // A subnet router: a remote device arrives on the LAN with the router's LAN address as source
    expect(networkSettings(["172.18.0.0/16"], ["192.168.20.10", "192.168.20.10"]).LocalNetworkSubnets).toEqual([
      "10.0.0.0/8",
      "172.16.0.0/12",
      "192.168.0.0/16",
      "!192.168.20.10",
    ]);
  });

  it("are set in Loge's own Jellyfin behind Caddy, with one restart per change", { timeout: 20_000 }, async () => {
    let net: Record<string, unknown> = {
      KnownProxies: [],
      LocalNetworkSubnets: [],
      EnableRemoteAccess: true,
      Other: 1,
    };
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => {
        body += d;
      });
      req.on("end", () => {
        const json = (v: unknown) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(v));
        };
        if (req.url === "/System/Info") return json({});
        if (req.url === "/health") return res.end("Healthy");
        if (req.url === "/Startup/Configuration") return json({});
        if (req.url === "/System/Configuration/network" && req.method === "POST") {
          net = JSON.parse(body) as Record<string, unknown>;
          res.writeHead(204);
          return res.end();
        }
        if (req.url === "/System/Configuration/network") return json(net);
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const d = mkdtempSync(join(tmpdir(), "loge-tailnet-jf-"));
    const store = new Store(d);
    store.setSecret("jellyfin.apikey", "key");
    const restarts: string[] = [];
    const ctxFor = (c: Config) =>
      ({
        config: c,
        store,
        secrets: new Secrets(store, c),
        url: () => url,
        container: () => "jf-id",
        log: () => {},
        docker: {
          call: async () => ({ IPAM: { Config: [{ Subnet: "172.18.0.0/16", Gateway: "172.18.0.1" }] } }),
          restart: async (id: string) => void restarts.push(id),
        },
      }) as unknown as Ctx;
    try {
      const first = await clientAddresses(ctxFor(ts));
      expect(first).toMatchObject({ status: "done", detail: expect.stringMatching(/restarted Jellyfin once/) });
      expect(restarts).toEqual(["jf-id"]);
      expect(net).toMatchObject({ KnownProxies: ["172.18.0.0/16"], EnableRemoteAccess: true, Other: 1 });
      expect((await clientAddresses(ctxFor(ts))).status).toBe("ok");
      // the list changes: set, and Jellyfin restarted for it
      const router = parseConfig({ ...raw, access: { mode: "tailscale", remote: ["192.168.20.10"] } });
      const second = await clientAddresses(ctxFor(router));
      expect(second).toMatchObject({
        status: "done",
        detail: expect.stringMatching(/^the real client address.*1 listed address and tailnet/),
      });
      expect(net.LocalNetworkSubnets).toContain("!192.168.20.10");
      expect(restarts).toHaveLength(2);
      expect((await clientAddresses(ctxFor(router))).status).toBe("ok");
      expect(restarts).toHaveLength(2);
      expect(net.LocalNetworkSubnets).not.toContain("!172.18.0.1");
      // own domain: whoever Docker passes on with its own address (IPv6) can be anyone, so not at home
      const domain = parseConfig({ ...raw, access: { mode: "domain", domain: "example.org", email: "a@example.org" } });
      expect((await clientAddresses(ctxFor(domain))).detail).not.toContain("listed address");
      expect(net.LocalNetworkSubnets).toContain("!172.18.0.1");
      expect((await clientAddresses(ctxFor(domain))).status).toBe("ok");
      expect(restarts).toHaveLength(3);
      // and back
      await clientAddresses(ctxFor(ts));
      expect(net.LocalNetworkSubnets).not.toContain("!172.18.0.1");
    } finally {
      server.close();
    }
  });

  it("is a step only for Loge's own Jellyfin behind Loge's Caddy", () => {
    const has = (c: Config) => steps(c).some((s) => s.service === "jellyfin" && s.step === "client addresses");
    expect(has(lan)).toBe(true);
    expect(has(ts)).toBe(true);
    // the user's own proxy is in front: Loge does not know its address
    expect(has(parseConfig({ ...raw, access: { mode: "proxy" } }))).toBe(false);
    // the user's own Jellyfin: its network settings are theirs
    expect(has(parseConfig({ ...raw, adopt: { jellyfin: { container: "media-box" } } }))).toBe(false);
  });
});

describe('"Open" on the tailnet name', () => {
  it("goes to the service's tailnet address, and to the LAN port for services without one", async () => {
    const d = mkdtempSync(join(tmpdir(), "loge-tailnet-open-"));
    writeFileSync(join(d, "loge.yaml"), stringify({ ...raw, access: { mode: "tailscale" } }));
    const fakeDocker = { listContainers: async () => [], inspect: async () => undefined } as unknown as Docker;
    const made = await createApp(d, fakeDocker, { fromCaddy: async () => true, panelPort: async () => 8080 });
    const want = entries(ts, pluginHosts(ts), svc(ts), `http://127.0.0.1:${TAILNET_PORTS.panel}`);
    made.store.set(OWNED_KEY, plan(null, N, want).owned);
    const h = await made.auth.createAdmin("admin", "correct horse", new Headers({ Host: `${N}:9443` }));
    const session = h
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const open = async (id: string, host: string) =>
      (
        await made.app.request(`/api/open/${id}`, {
          headers: { Host: host, Cookie: session, "X-Forwarded-Proto": "https" },
        })
      ).headers.get("location") ?? "";
    expect(await open("jellyfin", `${N}:9443`)).toMatch(new RegExp(`^https://${N}/\\.loge/signin\\?code=[\\w-]{32}$`));
    expect(await open("seerr", `${N}:9443`)).toMatch(new RegExp(`^https://${N}:8443/\\.loge/signin\\?code=`));
    // Radarr has no name on the tailnet: its LAN port, which the tailnet address reaches as plain HTTP
    expect(await open("radarr", `${N}:9443`)).toMatch(new RegExp(`^http://${N}:7878/\\.loge/signin\\?code=`));
    // on the LAN address nothing changes
    expect(await open("jellyfin", "192.168.1.5:8080")).toMatch(/^http:\/\/192\.168\.1\.5:8096\/\.loge\/signin\?code=/);

    // something else has the LAN port: no visitor and no sign-in code goes there, the tailnet address still works
    made.store.set("front.leftOut", [8096]);
    expect(await open("jellyfin", "192.168.1.5:8080")).toBe("");
    expect(await open("jellyfin", `${N}:9443`)).toMatch(new RegExp(`^https://${N}/`));
    made.store.set("front.leftOut", undefined);

    // the code from the tailnet "Open" is for the https origin Serve forwards (Host and X-Forwarded-Proto pass Caddy's
    // listener for Serve): the sign-in page's request there is accepted, on another origin it is not
    const code = new URL(await open("seerr", `${N}:9443`)).searchParams.get("code");
    const signin = (host: string, proto: string) =>
      made.app.request("/.loge/signin", {
        method: "POST",
        headers: {
          Host: host,
          Origin: `${proto}://${host}`,
          "X-Forwarded-Proto": proto,
          "Content-Type": "application/json",
          "X-Loge-Service": "seerr",
        },
        body: JSON.stringify({ code }),
      });
    expect((await signin(`${N}:5055`, "http")).status).toBe(401);
    // (the code was spent by the wrong try; a real sign-in is covered in test/ux4.test.ts)

    // no HSTS rule for the tailnet name: its other ports speak plain HTTP. Elsewhere the header stays as it was.
    const onTailnet = await made.app.request("/api/state", { headers: { Host: `${N}:9443` } });
    expect(onTailnet.headers.get("strict-transport-security")).toBe("max-age=0");
    const onLan = await made.app.request("/api/state", { headers: { Host: "192.168.1.5:8080" } });
    expect(onLan.headers.get("strict-transport-security")).toMatch(/max-age=1\d+/);
  });
});
