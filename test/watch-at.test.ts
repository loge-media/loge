// Where the panel sends people to watch (web/src/lib/watch-at.ts).
import { describe, expect, it } from "vitest";
import { readAppLink } from "../src/player/app-link.ts";
import { homeHost, watchAt } from "../web/src/lib/watch-at.ts";

type Args = Parameters<typeof watchAt>[0];
const service = (id: string, more = {}) => ({
  id,
  adopted: false,
  wanted: true,
  state: "running",
  port: id === "player" ? 8090 : 8096,
  tailnet: null,
  open: `/api/open/${id}`,
  ...more,
});
const ID = "9f2c".repeat(8);
const home = { kind: "home" as const, url: "http://192.168.1.10:8090" };
const LAN = { hostname: "192.168.1.10", protocol: "http:" };
const look = (p: Omit<Partial<Args>, "config"> & { config?: object }) =>
  watchAt({
    services: [service("jellyfin"), service("player")],
    lan: "192.168.1.10",
    app: { serverId: ID, addresses: [home] },
    here: LAN,
    ...p,
    config: { content: ["movies"], storage: { media: "/srv/media" }, ...p.config } as Args["config"],
  });
const urls = (p: Parameters<typeof look>[0]) => look(p)?.addresses.map((a) => a.url);

describe("where to watch", () => {
  it("asks who is watching on the way the panel signs in, and leaves every other way as it is", () => {
    expect(look({})?.watch).toBe("/api/open/player?path=/login");
    expect(look({ services: [service("jellyfin")], app: null })?.watch).toBe("/api/open/jellyfin");
    // no sign-in by the panel there: the player shows its own page to whoever is not signed in
    const own = look({
      services: [service("jellyfin", { adopted: true }), service("player")],
      config: { adopt: { jellyfin: { container: "mine" } } },
    });
    expect(own?.watch).toBe(own?.open);
    expect(own?.ownLogin).toBe(true);
  });

  it("is Loge's player when it runs, and Jellyfin in every other case", () => {
    expect(look({})).toMatchObject({ app: "player", open: "/api/open/player", addresses: [home] });
    const jellyfin = { app: "jellyfin", open: "/api/open/jellyfin", addresses: [{ url: "http://192.168.1.10:8096" }] };
    expect(look({ services: [service("jellyfin")], app: null })).toMatchObject(jellyfin);
    // switched on and not applied yet, and switched off while its container is still around
    for (const more of [{ state: "missing" }, { wanted: false }])
      expect(look({ services: [service("jellyfin"), service("player", more)] })).toMatchObject(jellyfin);
  });

  it("is nowhere before storage is set, and with audiobooks only", () => {
    expect(look({ config: { storage: undefined } })).toBeNull();
    expect(look({ config: { content: [] } })).toBeNull();
    expect(look({ services: [] })).toBeNull();
  });

  it("names an address other devices can use, whatever the panel was opened at", () => {
    const at = (hostname: string, protocol = "http:") => homeHost({ hostname, protocol }, "192.168.1.10");
    expect(at("nas")).toBe("nas");
    expect(at("192.168.20.10")).toBe("192.168.20.10");
    // this very computer, a reverse proxy or an own domain, the tailnet: 8096 is not there for the others at home
    for (const name of ["localhost", "127.0.0.1", "loge-test.tail1234.ts.net", "100.101.102.103"])
      expect(at(name), name).toBe("192.168.1.10");
    expect(at("loge.example.org", "https:")).toBe("192.168.1.10");
    expect(at("100.20.1.1")).toBe("100.20.1.1");
    expect(homeHost({ hostname: "localhost", protocol: "http:" }, null)).toBeNull();
  });

  it("says that the address at home is not known instead of showing 127.0.0.1", () => {
    const here = { hostname: "127.0.0.1", protocol: "http:" };
    const r = look({ services: [service("jellyfin")], app: null, lan: null, here });
    expect(r).toMatchObject({ addresses: [], noHome: true, open: "/api/open/jellyfin" });
    expect(r?.code(false)).toBeNull();
  });

  it("leads with the network card this page came over", () => {
    const other = { kind: "home" as const, url: "http://10.1.1.5:8090" };
    expect(urls({ app: { serverId: ID, addresses: [other, home] } })).toEqual([home.url, other.url]);
  });

  it("knows the ways in from elsewhere", () => {
    const access = { mode: "domain", domain: "example.org", hosts: { jellyfin: "films" } };
    const jellyfin = [service("jellyfin")];
    expect(urls({ services: jellyfin, app: null, config: { access } })).toEqual([
      "http://192.168.1.10:8096",
      "https://films.example.org",
    ]);
    const tailnet = "https://loge-test.tail1234.ts.net";
    const onTailnet = {
      services: [service("jellyfin", { tailnet, open: null })],
      app: null,
      config: { access: { mode: "tailscale" } },
      here: { hostname: "loge-test.tail1234.ts.net", protocol: "http:" },
    };
    expect(look(onTailnet)).toMatchObject({ open: tailnet });
    expect(urls(onTailnet)).toEqual(["http://192.168.1.10:8096", tailnet]);
  });

  it("points to the user's own Jellyfin where Loge found it, and makes up no port for it", () => {
    const config = { adopt: { jellyfin: { container: "mine" } } };
    // one of Loge's own that is still around is not the one
    const left = service("jellyfin", { wanted: false, state: "exited" });
    const mine = (port: number | null) => service("jellyfin", { adopted: true, port, open: null });
    expect(look({ config, app: null, services: [left, mine(18096)] })).toMatchObject({
      own: true,
      open: "http://192.168.1.10:18096",
      noHome: false,
    });
    expect(look({ config, app: null, services: [left, mine(null)] })).toMatchObject({
      open: null,
      addresses: [],
      noHome: false,
    });
  });

  it("gives a phone the domain, but the address at home to whom may watch there only", () => {
    const domain = { kind: "domain" as const, url: "https://play.example.org" };
    const r = look({ app: { serverId: ID, addresses: [home, domain] } });
    expect(readAppLink(r?.code(false) ?? "")).toEqual({ serverId: ID, addresses: [domain.url, home.url] });
    expect(readAppLink(r?.code(true) ?? "")).toEqual({ serverId: ID, addresses: [home.url, domain.url] });
    // a name is not in the apps' code, and the domain must not take its place
    const named = look({
      app: { serverId: ID, addresses: [domain] },
      here: { hostname: "nas", protocol: "http:" },
    });
    expect(named?.code(true)).toBe("http://nas:8090");
    expect(look({ services: [service("jellyfin")], app: null })?.code(true)).toBe("http://192.168.1.10:8096");
  });

  it("behind the user's own proxy: no way in that their setting or the page rules out", () => {
    const access = { mode: "proxy" };
    // the page came through the proxy: the player's port is not there under that name
    const proxied = { hostname: "loge.example.org", protocol: "https:" };
    expect(look({ config: { access }, here: proxied })?.open).toBe(home.url);
    expect(look({ config: { access } })?.open).toBe("/api/open/player");
    // the sign-in goes over HTTPS only: plain http at home would show the page and let nobody in
    const always = { access, player: { cookies: "always" } };
    for (const here of [LAN, proxied]) {
      const r = look({ config: always, here });
      expect(r).toMatchObject({ app: "player", open: null, addresses: [], noHome: false, theirs: "proxy" });
      expect(r?.code(true)).toBeNull();
    }
    // Jellyfin takes a sign-in over both, and in the other modes Loge knows itself what serves HTTPS
    const jellyfin = [service("jellyfin")];
    expect(urls({ services: jellyfin, app: null, config: always })).toEqual(["http://192.168.1.10:8096"]);
    expect(urls({ config: { player: always.player } })).toEqual([home.url]);
  });

  it("does not promise a sign-in where the user's own Jellyfin has no user for Loge", () => {
    const jellyfin = service("jellyfin", { adopted: true, open: null });
    const services = [jellyfin, service("player")];
    const adopt = { jellyfin: { container: "mine" } };
    const plain = { adopt, plugins: ["core", "player"] };
    expect(look({ services, config: plain })).toMatchObject({ open: home.url, ownLogin: true });
    // Loge's own Seerr needs that user, so then there is one
    const requests = { adopt, plugins: ["core", "player", "requests"] };
    expect(look({ services, config: requests })).toMatchObject({ open: "/api/open/player", ownLogin: false });
    const seerr = { ...requests, adopt: { ...adopt, seerr: { container: "theirs" } } };
    expect(look({ services, config: seerr })).toMatchObject({ open: home.url, ownLogin: true });
  });
});
