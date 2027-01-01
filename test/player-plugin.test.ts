// B2.3, the controller's side of the player: its container, Caddy in front of it, its settings step, the tailnet port
// that leaves Jellyfin where it is, and "Open" from the panel by a hand-off (docs/player.md §0.3).
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { type Service, specHash, versions } from "../src/catalog.ts";
import { type Config, PLAYER_TAILNET_PORT, parseConfig, proxyProblem, tailnetPorts } from "../src/config.ts";
import { Secrets } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { setOwnImageForTest } from "../src/own-image.ts";
import { createApp } from "../src/panel/server.ts";
import type { SignIn } from "../src/panel/sso.ts";
import { PlayerSettingsSchema } from "../src/player/contracts.ts";
import { canonical, settingsHash } from "../src/player/settings-hash.ts";
import { services, steps } from "../src/plugins/index.ts";
import { entries } from "../src/plugins/tailnet.ts";
import { Store } from "../src/secrets.ts";
import { playerBehind, playerFeatures, SESSION, settingsFor, sync, TOKEN } from "../src/wire/player.ts";

process.env.NODE_ENV = "production";

const dir = mkdtempSync(join(tmpdir(), "loge-player-plugin-"));
const IMAGE = `sha256:${"a".repeat(64)}`;
const raw = {
  version: 1,
  storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
  mode: "hybrid",
  plugins: ["core", "downloads", "streaming", "requests", "subtitles", "favourites", "player"],
  sources: { debrid: { provider: "example", keyFile: join(dir, "debrid.key") } },
  admin: { user: "admin", passwordFile: join(dir, "admin.pass") },
  locale: { language: "de", country: "CH" },
};
writeFileSync(join(dir, "debrid.key"), "k\n");
writeFileSync(join(dir, "admin.pass"), "correct horse\n");
const without = (c: Record<string, unknown>) => ({
  ...c,
  plugins: (c.plugins as string[]).filter((p) => p !== "player"),
});
const lan = parseConfig(raw);
const dom = parseConfig({ ...raw, access: { mode: "domain", domain: "example.org", email: "a@example.org" } });
const ts = parseConfig({ ...raw, access: { mode: "tailscale" } });
const proxy = parseConfig({ ...raw, access: { mode: "proxy" } });
const store = new Store(dir);
const svc = (c: Config) => services(c, new Secrets(store, c));
const byId = (c: Config, id: string) => svc(c).find((s) => s.id === id);
const file = (c: Config) => byId(c, "caddy")?.spec.env?.CADDYFILE ?? "";
const site = (f: string, address: string) => f.split(/\n\n/).find((b) => b.startsWith(`${address} {`)) ?? "";
const STRIP_PLAYER = "(__Host-)?loge-player";
const STRIP_PANEL = "better-auth";

beforeAll(() => setOwnImageForTest(IMAGE));
afterAll(() => setOwnImageForTest(undefined));

describe("the player's container", () => {
  it("runs from Loge's own image, read-only, without capabilities, the socket or the controller's data", () => {
    const p = byId(lan, "player");
    expect(p?.spec.image).toBe(IMAGE);
    expect(p?.spec.cmd).toEqual(["player"]);
    expect(p?.spec.user).toBe("1000:1000");
    expect(p?.spec.readOnly).toBe(true);
    expect(p?.spec.capDrop).toEqual(["ALL"]);
    expect(Object.keys(p?.spec.tmpfs ?? {})).toEqual(["/tmp"]);
    // films to take along are in a volume of their own, which updates do not copy
    expect(p?.spec.mounts).toEqual(["loge-player-data:/data", "loge-player-cache:/downloads"]);
    expect(JSON.stringify(p?.spec)).not.toMatch(/docker\.sock|:\/data\/secrets/);
    // its own health check, not the panel's from the image
    expect(p?.spec.healthcheck?.test.join(" ")).toContain("127.0.0.1:8090/api/health/live");
    // the internal token is in its environment, the session key and Seerr's key are not
    expect(p?.spec.env?.LOGE_PLAYER_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(p?.spec.env ?? {}).sort()).toEqual([
      "LOGE_PLAYER_DATA",
      "LOGE_PLAYER_DOWNLOADS",
      "LOGE_PLAYER_TOKEN",
      "TZ",
    ]);
  });

  it("never publishes the internal listener on every address", () => {
    for (const c of [lan, dom, ts, proxy]) {
      const p = byId(c, "player");
      // outside a container (these tests) the controller reaches it on the host's loopback; never 0.0.0.0
      for (const k of Object.keys(p?.ports ?? {})) expect(k).toBe("127.0.0.1:8091");
      expect(Object.keys(byId(c, "caddy")?.ports ?? {}).join()).not.toContain("8091");
    }
  });

  it("is behind Caddy on 8090, except with the user's own proxy", () => {
    expect(byId(lan, "player")?.hostPort).toBeUndefined();
    expect(byId(lan, "player")?.lanPort).toBe(8090);
    expect(byId(lan, "caddy")?.ports?.["0.0.0.0:8090"]).toBe("8090/tcp");
    expect(byId(proxy, "player")?.hostPort).toBe(8090);
    // over IPv6 a stranger would come with the same address as a proxy on this host: closed once one is trusted
    const trusting = byId(
      parseConfig({ ...raw, access: { mode: "proxy" }, player: { trustedProxies: ["172.18.0.1"] } }),
      "player",
    );
    expect(trusting).toMatchObject({ lanPort: 8090, ports: { "0.0.0.0:8090": "8090/tcp" } });
    expect(trusting?.hostPort).toBeUndefined();
    const v6 = parseConfig({
      ...raw,
      access: { mode: "proxy" },
      player: { trustedProxies: ["172.18.0.1", "fd00::5"] },
    });
    expect(byId(v6, "player")?.hostPort).toBe(8090);
    expect(byId(proxy, "caddy")).toBeUndefined();
  });

  it("has no container without an own image, and leaves the others alone", () => {
    setOwnImageForTest(null);
    try {
      expect(byId(lan, "player")).toBeUndefined();
      expect(byId(lan, "jellyfin")).toBeDefined();
    } finally {
      setOwnImageForTest(IMAGE);
    }
  });

  it("has a step id of its own, after Seerr's", () => {
    const list = steps(lan).map((s) => `${s.service}/${s.id}`);
    expect(new Set(list).size).toBe(list.length);
    expect(list).toContain("player/playerConnect");
    expect(list.indexOf("player/playerConnect")).toBeGreaterThan(list.indexOf("seerr/requestsSetup"));
  });
});

describe("spec hash", () => {
  /** The hash as it was before B2.3 (catalog.ts at 0.2.x), for services without the new fields. */
  const oldHash = (svc: Service) => {
    const s = svc.spec;
    const canonical = JSON.stringify({
      image: s.image,
      env: Object.entries(s.env ?? {}).sort(),
      mounts: s.mounts ?? [],
      user: s.user ?? null,
      init: s.init ?? false,
      port: svc.port ?? null,
      hostPort: svc.hostPort ?? null,
      cmd: s.cmd ?? null,
      ...(s.entrypoint ? { entrypoint: s.entrypoint } : {}),
      ...(s.devices?.length ? { devices: s.devices } : {}),
      ...(s.gpus ? { gpus: s.gpus } : {}),
      ...(svc.ports ? { ports: svc.ports } : {}),
    });
    return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  };

  const hostless = (s: Service): Service => ({ ...s, spec: { ...s.spec, hostname: undefined } });

  it("is unchanged for every existing container, with and without the player switched on", () => {
    const bazarr = byId(lan, "bazarr") as Service;
    expect(bazarr.spec.hostname).toBe("bazarr");
    expect(specHash(bazarr)).not.toBe(oldHash(bazarr));
    // Bazarr alone is made anew once, for the host name it has had since #248
    for (const c of [parseConfig(without(raw)), lan, dom, ts, proxy])
      for (const s of svc(c).filter((x) => !["player", "discovery", "caddy"].includes(x.id)))
        expect(specHash(s.id === "bazarr" ? hostless(s) : s)).toBe(oldHash(s));
    // Caddy too, as long as the player is off: its Caddyfile does not change
    const off = parseConfig(without(raw));
    const caddy = byId(off, "caddy");
    expect(caddy && specHash(caddy)).toBe(caddy && oldHash(caddy));
    expect(file(off)).not.toContain("loge-player");
    // in every access mode: nothing the player adds is in the Caddyfile while it is off
    for (const mode of [{}, { mode: "domain", domain: "example.org", email: "a@example.org" }, { mode: "tailscale" }]) {
      const f = file(parseConfig({ ...without(raw), access: mode }));
      expect(f).not.toContain("loge-player");
      expect(f).not.toContain("X-Forwarded-Proto");
      expect(f).not.toContain("48090");
    }
  });

  it("counts the new fields when they are set", () => {
    const p = byId(lan, "player") as Service;
    const plain: Service = { ...p, spec: { ...p.spec, readOnly: undefined } };
    expect(specHash(p)).not.toBe(specHash(plain));
    const empty: Service = { ...plain, spec: { ...plain.spec, capDrop: [], tmpfs: {}, healthcheck: undefined } };
    const bare: Service = {
      ...plain,
      spec: { ...plain.spec, capDrop: undefined, tmpfs: undefined, healthcheck: undefined },
    };
    expect(specHash(empty)).toBe(specHash(bare));
  });
});

describe("Caddy in front of the player", () => {
  it("serves the whole site on 8090, answers 404 for its internal paths and keeps the panel's cookies away", () => {
    const s = site(file(lan), "http://:8090");
    expect(s).toContain("reverse_proxy player:8090 {");
    expect(s).toContain("@internal path_regexp (?i)^/internal(/|$)");
    expect(s).toContain("handle @internal {\n\t\trespond 404\n\t}");
    expect(s).toContain(STRIP_PANEL);
    expect(s).not.toContain(STRIP_PLAYER);
    // no sign-in page of the panel and no session check on the player's origin
    expect(s).not.toContain("/.loge");
    expect(s).not.toContain("forward_auth");
    expect(s.indexOf("respond 404")).toBeLessThan(s.indexOf("reverse_proxy"));
  });

  it("tells the player when somebody else's proxy is in front, except where Tailscale Serve is", () => {
    // Only a request without any of these is direct; everything else gets the mark. It is a `header_up`: a
    // `request_header` would come before Caddy removes the hop-by-hop headers (scripts/smoke.sh asks a real Caddy).
    const signs = ["X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Real-IP", "Forwarded"];
    for (const s of [site(file(lan), "http://:8090"), site(file(dom), "play.example.org")]) {
      const direct = s.slice(s.indexOf("@direct {"), s.indexOf("handle @direct {"));
      for (const h of [...signs, "CF-Connecting-IP", "True-Client-IP"])
        expect(direct).toContain(`\tnot header ${h} *\n`);
      const [, clean = "", rest = ""] = s.split("reverse_proxy player:8090 {");
      expect(clean).not.toContain("X-Loge-Proxied");
      expect(clean).toMatch(/\}\s+\}\s+handle \{\s+$/);
      expect(rest).toContain("header_up X-Loge-Proxied 1\n");
      expect(s).not.toContain("request_header");
    }
    expect(site(file(ts), "http://:48090")).not.toContain("X-Loge-Proxied");
    // the other services never hear of it, so without the player nothing about Caddy changes
    expect(file(lan).split("X-Loge-Proxied").length).toBe(2);
    expect(file(parseConfig(without(raw)))).not.toContain("@direct");
    // the address of a film in Loge's app is good for the film, so Caddy's log does not have it
    const filter = "log default {\n\tformat filter {\n\t\trequest>uri regexp /jf/t/[^/?]+ /jf/t/***\n\t}\n}";
    for (const c of [lan, dom, ts]) expect(file(c)).toContain(filter.replace(/\n/g, "\n\t"));
    expect(file(parseConfig(without(raw)))).not.toContain("log default");
  });

  it("keeps the player's cookies from every other service", () => {
    const f = file(lan);
    for (const port of [8096, 5055, 7878, 8989, 9696, 3000, 6500]) {
      const s = site(f, `http://:${port}`);
      expect(s, `:${port}`).toContain(STRIP_PLAYER);
      expect(s, `:${port}`).toContain(STRIP_PANEL);
    }
  });

  it("has play.<domain> with an own domain, and the panel there never gets the player's cookies", () => {
    const f = file(dom);
    const s = site(f, "play.example.org");
    expect(s).toContain("reverse_proxy player:8090 {");
    expect(s).toContain("handle @internal {\n\t\trespond 404\n\t}");
    expect(site(f, "loge.example.org")).toContain(STRIP_PLAYER);
    expect(site(f, "watch.example.org")).toContain(STRIP_PLAYER);
  });

  it("has a listener for Tailscale Serve, and Serve sends the player's tailnet port there", () => {
    const f = file(ts);
    expect(f).toContain("\tservers :48090 {\n\t\ttrusted_proxies static {$LOGE_GATEWAY}");
    expect(site(f, "http://:48090")).toContain("respond @internal 404");
    expect(byId(ts, "caddy")?.ports?.["127.0.0.1:48090"]).toBe("48090/tcp");
    const e = entries(ts, [{ service: "player", key: "player", target: "player:8090" }], svc(ts), undefined);
    expect(e).toEqual([{ key: "player", title: "Loge player", port: 7443, target: "http://127.0.0.1:48090" }]);
  });

  it("tells the player that Serve's visitors came over HTTPS, on its Serve listener only", () => {
    const f = file(ts);
    const s = site(f, "http://:48090");
    // inside the reverse_proxy, after Caddy's own X-Forwarded-* defaults
    const proxyBlock = s.slice(s.indexOf("reverse_proxy player:8090 {"));
    expect(proxyBlock).toContain("\t\theader_up X-Forwarded-Proto https\n");
    expect(f.split("header_up X-Forwarded-Proto").length).toBe(2);
    expect(site(file(lan), "http://:8090")).not.toContain("header_up X-Forwarded-Proto");
    for (const port of [48096, 45055, 48080]) expect(site(f, `http://:${port}`), `:${port}`).not.toContain("Proto");
  });
});

describe("the player's tailnet port (D5)", () => {
  const old = {
    ...without(raw),
    access: {
      mode: "tailscale",
      tailscale: {
        socket: "/run/tailscale/tailscaled.sock",
        ports: { jellyfin: 443, seerr: 8443, panel: 9443, audiobooks: 10443 },
      },
    },
  };

  it("leaves a file from 0.2.x as it was, and gives the player 7443 when it is switched on", () => {
    const c = parseConfig(old);
    expect(c.access.tailscale?.ports).toEqual({ jellyfin: 443, seerr: 8443, panel: 9443, audiobooks: 10443 });
    expect(tailnetPorts(c)).not.toHaveProperty("player");
    expect(c.access.hosts.player).toBe("play");
    const on = parseConfig({ ...old, plugins: [...old.plugins, "player"] });
    expect(on.access.tailscale?.ports.jellyfin).toBe(443);
    expect(tailnetPorts(on).player).toBe(PLAYER_TAILNET_PORT);
  });

  it("refuses a player port that another name already has", () => {
    const clash = {
      ...old,
      plugins: [...old.plugins, "player"],
      access: {
        ...old.access,
        tailscale: { ...old.access.tailscale, ports: { ...old.access.tailscale.ports, player: 443 } },
      },
    };
    expect(() => parseConfig(clash)).toThrow(/each service needs its own port/);
    // with the player off its port does not count
    expect(() => parseConfig({ ...clash, plugins: old.plugins })).not.toThrow();
  });
});

describe("the player's settings", () => {
  it("follow the plugins, the access mode and the language", () => {
    const s = settingsFor({ config: lan, store, secrets: new Secrets(store, lan) });
    expect(PlayerSettingsSchema.parse(s)).toEqual(s);
    expect(s.jellyfin.url).toBe("http://jellyfin:8096");
    expect(s.trustedProxies).toEqual(["caddy"]);
    expect(s.language).toEqual({ audio: ["original", "en"], ui: "de", country: "CH" });
    expect(s.requests.newRequesters).toBe("import");
    // Seerr's key is not known yet: no requests and no key
    expect(s.seerr).toBeNull();
    expect(s.features).toEqual(["films", "series", "streaming", "keep"]);
    expect(settingsFor({ config: proxy, store, secrets: new Secrets(store, proxy) }).trustedProxies).toEqual([]);
  });

  it("follow what the panel saves for the first request of someone new", () => {
    const at = (player?: object) => {
      const config = parseConfig({ ...raw, player });
      return settingsFor({ config, store, secrets: new Secrets(store, config) });
    };
    for (const newRequesters of ["import", "auto", "admin"] as const)
      expect(at({ newRequesters }).requests).toEqual({ newRequesters });
    // the default written out is no change: Apply sends nothing
    expect(settingsHash(at({ newRequesters: "import" }))).toBe(settingsHash(at()));
    expect(settingsHash(at({ newRequesters: "admin" }))).not.toBe(settingsHash(at()));
  });

  it("name the streaming catalogue once it exists, and settings saved without it still load", () => {
    const { catalog, ...before } = settingsFor({ config: lan, store, secrets: new Secrets(store, lan) });
    expect(catalog).toBeNull();
    expect(PlayerSettingsSchema.parse(before).catalog).toBeNull();
    const user = { uuid: "synthetic-uuid", encryptedPassword: "synthetic-password" };
    const st = { get: (k: string) => (k === "aiostreams" ? user : store.get(k)) } as typeof store;
    const at = (config: typeof lan) => settingsFor({ config, store: st, secrets: new Secrets(store, config) }).catalog;
    expect(at(lan)).toBe("http://aiostreams:3000/stremio/synthetic-uuid/synthetic-password/manifest.json");
    expect(at(parseConfig({ ...raw, plugins: ["core", "downloads", "player"], mode: "download" }))).toBeNull();
  });

  it("trust the user's own proxy and its HTTPS only where they name it, in proxy mode", () => {
    const player = {
      trustedProxies: ["192.0.2.0/24", "2001:db8::/32", "edge-proxy", "198.51.100.7"],
      cookies: "always",
    };
    const own = parseConfig({ ...raw, access: { mode: "proxy" }, player });
    const s = settingsFor({ config: own, store, secrets: new Secrets(store, own) });
    expect(s.trustedProxies).toEqual(player.trustedProxies);
    expect(s.cookies).toEqual({ secure: "always" });
    expect(s.hsts).toBe(false);
    expect(s.requests.newRequesters).toBe("import");
    // with Loge's Caddy in front it is Caddy, whatever the file says
    const fronted = parseConfig({ ...raw, player });
    const f = settingsFor({ config: fronted, store, secrets: new Secrets(store, fronted) });
    expect(f.trustedProxies).toEqual(["caddy"]);
    expect(f.cookies).toEqual({ secure: "auto" });
    expect(f.hsts).toBe(true);
    // without the keys nothing changes, so the settings hash stays and Apply reports nothing
    const plain = settingsFor({ config: proxy, store, secrets: new Secrets(store, proxy) });
    expect(plain.trustedProxies).toEqual([]);
    expect(plain.cookies).toEqual({ secure: "auto" });
    expect(proxy.player).toBeUndefined();
  });

  it("refuse proxy entries that are not an address, a range or a host name, and more than 8", () => {
    for (const bad of ["10.0.0.0/33", "not a host", "-edge", "http://edge", "a".repeat(254), "edge/8", ""]) {
      expect(() => parseConfig({ ...raw, access: { mode: "proxy" }, player: { trustedProxies: [bad] } }), bad).toThrow(
        /player\.trustedProxies/,
      );
    }
    const nine = Array.from({ length: 9 }, (_, i) => `10.0.0.${i + 1}`);
    expect(() => parseConfig({ ...raw, player: { trustedProxies: nine } })).toThrow(/player\.trustedProxies/);
    expect(() => parseConfig({ ...raw, player: { cookies: "sometimes" } })).toThrow(/player\.cookies/);
  });

  it("names an entry that trusts strangers, or that no proxy has, and still loads it", () => {
    for (const wide of [
      "0.0.0.0/0",
      "::/0",
      "128.0.0.0/1",
      "10.0.0.0/7",
      "100.64.0.0/10",
      "203.0.113.0/24",
      "2001:db8::/32",
    ])
      expect(proxyProblem(wide), wide).toMatch(/too wide/);
    for (const own of ["127.0.0.1", "::1", "localhost", "LOCALHOST", "::ffff:127.0.0.1", "127.0.0.0/8"])
      expect(proxyProblem(own), own).toMatch(/never your proxy's address/);
    for (const none of ["0.0.0.0", "::", "0.0.0.0/32"]) expect(proxyProblem(none), none).toMatch(/no address a proxy/);
    for (const fine of [
      "192.168.20.10",
      "172.18.0.1",
      "172.16.0.0/12",
      "10.0.0.0/8",
      "fd00::/8",
      "198.51.100.7",
      "2001:db8::5",
      "edge-proxy",
    ])
      expect(proxyProblem(fine), fine).toBeUndefined();
    const old = parseConfig({ ...raw, access: { mode: "proxy" }, player: { trustedProxies: ["0.0.0.0/0"] } });
    expect(old.player?.trustedProxies).toEqual(["0.0.0.0/0"]);
  });

  it("offer requests only with Seerr's key and somewhere for them to go", () => {
    const d = mkdtempSync(join(tmpdir(), "loge-player-seerr-"));
    const st = new Store(d);
    st.setSecret("seerr.apikey", "synthetic-seerr-key");
    const s = settingsFor({ config: lan, store: st, secrets: new Secrets(st, lan) });
    expect(s.seerr).toEqual({ url: "http://seerr:5055", apiKey: "synthetic-seerr-key" });
    expect(s.features).toContain("requests");
    const streamingOnly = parseConfig({
      ...raw,
      mode: "streaming",
      plugins: ["core", "streaming", "requests", "player"],
    });
    expect(playerFeatures(streamingOnly)).not.toContain("requests");
    expect(settingsFor({ config: streamingOnly, store: st, secrets: new Secrets(st, streamingOnly) }).seerr).toBeNull();
  });

  it("hash the same whatever the key order", () => {
    const s = settingsFor({ config: lan, store, secrets: new Secrets(store, lan) });
    const reverse = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(reverse)
        : v && typeof v === "object"
          ? Object.fromEntries(
              Object.entries(v)
                .reverse()
                .map(([k, x]) => [k, reverse(x)]),
            )
          : v;
    const shuffled = reverse(s) as typeof s;
    expect(Object.keys(shuffled)[0]).toBe("panelUrl");
    expect(settingsHash(shuffled)).toBe(settingsHash(s));
    expect(canonical({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
  });

  it("say who may open a profile without signing in, and leave Tailscale out where Loge has no way in of its own", () => {
    const own = (c: Config) => {
      const s = new Store(mkdtempSync(join(tmpdir(), "loge-player-open-profiles-")));
      return settingsFor({ config: c, store: s, secrets: new Secrets(s, c) });
    };
    const at = (mode: Record<string, unknown>, openProfiles?: string) =>
      own(parseConfig({ ...raw, access: mode, ...(openProfiles ? { player: { openProfiles } } : {}) }));
    const domain = { mode: "domain", domain: "example.org", email: "a@example.org" };
    for (const m of [{ mode: "lan" }, domain, { mode: "tailscale" }]) {
      expect(at(m).openProfiles, m.mode).toBe("home");
      expect(at(m, "never").openProfiles, m.mode).toBe("never");
      expect(at(m, "tailnet").openProfiles, m.mode).toBe(m.mode === "tailscale" ? "tailnet" : "home");
      // where something is reachable from outside, a visitor whose address Docker hides is nobody known
      expect(at(m).hiddenIsHome, m.mode).toBe(m.mode === "lan");
    }
    expect(() => at({ mode: "lan" }, "always")).toThrow(/openProfiles/);
  });

  it("do not call a hidden address home before the Apply that closes the way in from outside", () => {
    const s = new Store(mkdtempSync(join(tmpdir(), "loge-player-home-only-")));
    const ctx = { config: lan, store: s, secrets: new Secrets(s, lan) };
    s.set("player.homeOnly", false); // as the last Apply left it, in another access mode
    expect(settingsFor(ctx).hiddenIsHome).toBe(false);
    s.set("player.homeOnly", true);
    expect(settingsFor(ctx).hiddenIsHome).toBe(true);
  });

  it("name the panel for the Loge login with the count of its passwords, and never a password or its hash", () => {
    const s = new Store(mkdtempSync(join(tmpdir(), "loge-player-panel-")));
    const ctx = { config: lan, store: s, secrets: new Secrets(s, lan) };
    expect(settingsFor(ctx).loge).toEqual({ url: "http://loge-panel:8080", epoch: 0 });
    s.set("panel.passwordEpoch", 2);
    expect(settingsFor(ctx).loge?.epoch).toBe(2);
  });

  it("are sent once; a second run changes nothing", async () => {
    let stored: unknown = null;
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization === `Bearer ${store.secret(TOKEN)}`}`);
      if (req.headers.authorization !== `Bearer ${store.secret(TOKEN)}`) return res.writeHead(401).end();
      if (req.method === "GET")
        return res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ hash: stored ? settingsHash(PlayerSettingsSchema.parse(stored)) : null }));
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        stored = JSON.parse(body);
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const ctx = { config: lan, store, secrets: new Secrets(store, lan) };
      store.secret(TOKEN, () => "f".repeat(64));
      expect((await sync(ctx, base)).status).toBe("done");
      expect((stored as { session: { secret: string } }).session.secret).toBe(store.secret(SESSION));
      expect((await sync(ctx, base)).status).toBe("ok");
      expect(seen.filter((l) => l.startsWith("PUT"))).toHaveLength(1);
      expect(seen.every((l) => l.endsWith("true"))).toBe(true);
      // the player is behind from a new Loge password on until it took the settings
      expect(playerBehind(store)).toBe(false);
      store.set("panel.passwordEpoch", 7);
      expect(playerBehind(store)).toBe(true);
      await expect(sync(ctx, "http://127.0.0.1:9")).rejects.toThrow();
      expect(playerBehind(store)).toBe(true);
      expect((await sync(ctx, base)).status).toBe("done");
      expect(playerBehind(store)).toBe(false);
      // also when it knew already: a sign-in with the new password told it (src/player/routes/internal.ts)
      store.set("player.passwordEpoch", 6);
      expect((await sync(ctx, base)).status).toBe("ok");
      expect(playerBehind(store)).toBe(false);
    } finally {
      server.close();
    }
  });
});

describe("Open from the panel", () => {
  const fakeDocker = { listContainers: async () => [], inspect: async () => undefined } as unknown as Docker;
  const signIn: SignIn = {
    jellyfin: vi.fn(async () => ({ serverId: "srv", serverName: "Loge", userId: "u1", accessToken: "tok" })),
    seerr: vi.fn(async () => []),
    app: vi.fn(async () => []),
    player: vi.fn(async () => ({ code: "C".repeat(43) })),
  };
  let config: Config = lan;
  let app: Awaited<ReturnType<typeof createApp>>["app"];
  let session = "";
  let apiToken = "";
  const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers });

  beforeAll(async () => {
    const d = mkdtempSync(join(tmpdir(), "loge-player-open-"));
    writeFileSync(join(d, "loge.yaml"), stringify(raw));
    new Store(d).set("panel.passwordEpoch", 5);
    const made = await createApp(d, fakeDocker, {
      fromCaddy: async () => true,
      panelPort: async () => 8080,
      signIn,
      config: () => config,
    });
    app = made.app;
    const h = await made.auth.createAdmin("admin", "correct horse", new Headers({ Host: "nas:8080" }));
    session = h
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    apiToken = (await made.auth.apiTokenFor(new Headers({ Host: "nas:8080" }), h.getSetCookie())) ?? "";
  });

  it("asks for the panel's login first", async () => {
    const r = await get("/api/open/player", { Host: "nas:8080" });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe(`/login?next=${encodeURIComponent("/api/open/player")}`);
    expect(signIn.player).not.toHaveBeenCalled();
  });

  it("is on the Services page with Loge's version, the others with their image", async () => {
    const r = await get("/api/services", { Host: "nas:8080", Cookie: session, "X-Loge-Token": apiToken });
    const list = (await r.json()) as { id: string; image: string }[];
    expect(list.find((s) => s.id === "player")?.image).toBe(`Loge ${versions.loge}`);
    expect(list.find((s) => s.id === "jellyfin")?.image).toBe(versions.images.jellyfin);
  });

  it("hands the session over by a code in the fragment, never through the apps' login", async () => {
    const r = await get("/api/open/player", { Host: "nas:8080", Cookie: session });
    expect(r.status).toBe(302);
    const to = r.headers.get("location") ?? "";
    expect(to).toBe(`http://nas:8090/auth/handoff#code=${"C".repeat(43)}`);
    expect(new URL(to).search).toBe("");
    expect(signIn.player).toHaveBeenCalledWith("admin", 5);
    expect(signIn.app).not.toHaveBeenCalled();
    expect(signIn.jellyfin).not.toHaveBeenCalled();
  });

  it('lets the player ask who is watching first, for "Watch now" only', async () => {
    const ask = async (path: string, Cookie = session) =>
      (await get(`/api/open/player?path=${path}`, { Host: "nas:8080", ...(Cookie ? { Cookie } : {}) })).headers.get(
        "location",
      );
    const code = `http://nas:8090/auth/handoff#code=${"C".repeat(43)}`;
    expect(await ask("/login")).toBe(`${code}&who=1`);
    for (const other of ["/", "/films", "//example.org/login"]) expect(await ask(other)).toBe(code);
    // kept over the panel's own sign-in
    expect(await ask("/login", "")).toBe(`/login?next=${encodeURIComponent("/api/open/player?path=/login")}`);
  });

  it("mints a session only for a link typed or clicked in the panel, not for another site's", async () => {
    const calls = () => (signIn.player as ReturnType<typeof vi.fn>).mock.calls.length;
    for (const site of ["cross-site", "same-site", "Cross-Site"]) {
      const before = calls();
      const r = await get("/api/open/player", { Host: "nas:8080", Cookie: session, "Sec-Fetch-Site": site });
      expect(r.status, site).toBe(403);
      expect(r.headers.get("location"), site).toBeNull();
      expect(calls(), site).toBe(before);
    }
    for (const site of ["none", "same-origin", undefined]) {
      const before = calls();
      const r = await get("/api/open/player", {
        Host: "nas:8080",
        Cookie: session,
        ...(site ? { "Sec-Fetch-Site": site } : {}),
      });
      expect(r.status, String(site)).toBe(302);
      expect(r.headers.get("location"), String(site)).toMatch(/\/auth\/handoff#code=/);
      expect(calls(), String(site)).toBe(before + 1);
    }
  });

  it("goes to play.<domain> from the own domain", async () => {
    config = dom;
    try {
      const r = await get("/api/open/player", {
        Host: "loge.example.org",
        "X-Forwarded-Proto": "https",
        Cookie: session,
      });
      expect(r.headers.get("location")).toMatch(/^https:\/\/play\.example\.org\/auth\/handoff#code=C+$/);
    } finally {
      config = lan;
    }
  });

  it("has no player to open while it is off, and the generic route does not sign in to it", async () => {
    config = parseConfig(without(raw));
    try {
      expect((await get("/api/open/player", { Host: "nas:8080", Cookie: session })).status).toBe(404);
    } finally {
      config = lan;
    }
    // no sign-in page for the player on its origin
    expect((await get("/.loge/signin", { Host: "nas:8090", "X-Loge-Service": "player" })).status).toBe(404);
  });

  it("never takes the player's cookie for a panel session", async () => {
    const fwd = { "X-Forwarded-Host": "nas:8989", "X-Forwarded-Uri": "/", "X-Forwarded-Method": "GET" };
    for (const cookie of ["loge-player=sealed.value", "__Host-loge-player=sealed.value"])
      expect((await get("/api/sso/verify?service=sonarr", { ...fwd, Cookie: cookie })).status).toBe(401);
    expect((await get("/api/open/player", { Host: "nas:8080", Cookie: "loge-player=sealed.value" })).status).toBe(302);
    expect((await get("/api/config", { Host: "nas:8080", Cookie: "loge-player=sealed.value" })).status).toBe(401);
  });
});
