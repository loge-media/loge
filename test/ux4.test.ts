// UX4: Caddy in front of the services on their LAN ports, the session check for the *arr apps, the sign-in page for
// Jellyfin and Seerr.
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { type Config, parseConfig } from "../src/config.ts";
import { Secrets } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { createApp } from "../src/panel/server.ts";
import { appLogin, Codes, hostnameOf, type SignIn, safePath } from "../src/panel/sso.ts";
import { services } from "../src/plugins/index.ts";
import { Store } from "../src/secrets.ts";

process.env.NODE_ENV = "production";

const dir = mkdtempSync(join(tmpdir(), "loge-ux4-"));
const raw = {
  version: 1,
  storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
  mode: "hybrid",
  plugins: ["core", "downloads", "streaming", "requests", "subtitles", "audiobooks"],
  sources: { debrid: { provider: "example", keyFile: join(dir, "debrid.key") } },
  admin: { user: "admin", passwordFile: join(dir, "admin.pass") },
};
writeFileSync(join(dir, "debrid.key"), "k\n");
writeFileSync(join(dir, "admin.pass"), "correct horse\n");
const lan = parseConfig(raw);
const dom = parseConfig({ ...raw, access: { mode: "domain", domain: "example.org", email: "a@example.org" } });
const proxy = parseConfig({ ...raw, access: { mode: "proxy" } });
const svc = (c: Config) => services(c, new Secrets(new Store(dir), c));
const byId = (c: Config, id: string) => svc(c).find((s) => s.id === id);

const STRIP = 'header_up Cookie "(^|;\\s*)better-auth\\.[A-Za-z_]+=[^;]*" ""';
/** On every listener a client reaches itself: its address is the connection's, what it says about itself is dropped. */
const WHO = [
  "header_up X-Forwarded-For {remote_host}",
  "header_up -Tailscale-User-Login",
  "header_up -Tailscale-User-Name",
  "header_up -Tailscale-User-Profile-Pic",
  "header_up -Tailscale-Headers-Info",
];

describe("Caddy in front (LAN and own domain)", () => {
  it("moves the host port of every service with a web UI to Caddy, the same numbers as before", () => {
    const list = svc(lan);
    const caddy = list.find((s) => s.id === "caddy");
    expect(
      Object.keys(caddy?.ports ?? {})
        .map((p) => p.replace(/^0\.0\.0\.0:/, ""))
        .map(Number)
        .sort(),
    ).toEqual([13378, 3000, 5055, 6500, 6767, 7878, 8096, 8989, 9696]);
    // never on IPv6: Docker would pass such a visitor on with an address of its own, which looks like home
    for (const c of [lan, dom])
      for (const p of Object.keys(byId(c, "caddy")?.ports ?? {})) expect(p).toMatch(/^(0\.0\.0\.0:\d+|80|443)$/);
    for (const [id, port] of [
      ["jellyfin", 8096],
      ["seerr", 5055],
      ["prowlarr", 9696],
      ["sonarr", 8989],
      ["radarr", 7878],
      ["bazarr", 6767],
      // #26: these keep their own login, but must not get the panel's cookie from the browser either
      ["rdtclient", 6500],
      ["aiostreams", 3000],
      ["audiobookshelf", 13378],
    ] as const) {
      expect(byId(lan, id)?.hostPort).toBeUndefined();
      expect(byId(lan, id)?.lanPort).toBe(port);
    }
    // no container but Caddy publishes a port: a browser's request to any service passes the cookie strip
    expect(list.filter((s) => s.hostPort).map((s) => s.id)).toEqual([]);
    const noDebrid = svc(parseConfig({ ...raw, sources: {} }));
    expect(noDebrid.find((s) => s.id === "qbittorrent")).toMatchObject({ lanPort: 8081 });
    expect(noDebrid.find((s) => s.id === "qbittorrent")?.hostPort).toBeUndefined();
    expect(noDebrid.find((s) => s.id === "caddy")?.ports).toMatchObject({ "0.0.0.0:8081": "8081/tcp" });
    // no port published twice
    const published = list.flatMap((s) => [...(s.hostPort ? [s.hostPort] : []), ...Object.keys(s.ports ?? {})]);
    expect(new Set(published).size).toBe(published.length);
    // LAN mode: not 80/443
    expect(caddy?.ports?.[80]).toBeUndefined();
    expect(byId(dom, "caddy")?.ports).toMatchObject({ 80: "80/tcp", 443: "443/tcp", "0.0.0.0:8096": "8096/tcp" });
  });

  it("keeps the *arr apps' own login on behind Caddy (#27)", () => {
    // Caddy guards the host ports only; with the login off every container on the loge network could open the apps
    for (const c of [lan, dom, proxy])
      for (const id of ["sonarr", "radarr", "prowlarr"] as const) {
        const env = byId(c, id)?.spec.env ?? {};
        expect(env[`${id.toUpperCase()}__AUTH__METHOD`]).toBe("Forms");
        expect(env[`${id.toUpperCase()}__AUTH__REQUIRED`]).toBe("Enabled");
      }
    // an existing proxy of the user's: ports as before B2.UX4
    expect(byId(proxy, "sonarr")?.hostPort).toBe(8989);
    expect(byId(proxy, "jellyfin")?.hostPort).toBe(8096);
    expect(byId(proxy, "caddy")).toBeUndefined();
  });

  it("checks the Loge session in front of the *arr apps and keeps the panel's cookie from every service", () => {
    const f = byId(lan, "caddy")?.spec.env?.CADDYFILE ?? "";
    expect(f).toContain(
      [
        "http://:8989 {",
        "\thandle /.loge/* {",
        "\t\treverse_proxy loge-panel:8080 {",
        "\t\t\theader_up X-Loge-Service sonarr",
        ...WHO.map((l) => `\t\t\t${l}`),
        "\t\t}",
        "\t}",
        "\thandle {",
        // the app's own login page: Loge signs the browser in instead
        "\t\t@login {",
        "\t\t\tmethod GET",
        "\t\t\tpath /login",
        "\t\t\tnot query loge=0",
        "\t\t}",
        "\t\tredir @login /.loge/signin?{query} 302",
        "\t\tforward_auth loge-panel:8080 {",
        "\t\t\turi /api/sso/verify?service=sonarr",
        ...WHO.map((l) => `\t\t\t${l}`),
        "\t\t}",
        "\t\treverse_proxy sonarr:8989 {",
        `\t\t\t${STRIP}`,
        ...WHO.map((l) => `\t\t\t${l}`),
        "\t\t}",
        "\t}",
        "}",
      ].join("\n"),
    );
    // nothing a LAN client sends about itself counts on these listeners: no trusted proxy anywhere in this file
    expect(f).not.toContain("trusted_proxies");
    expect(f).not.toContain("{client_ip}");
    // all four session-gated apps, and only they, have the session check
    expect(f.match(/forward_auth/g)).toHaveLength(4);
    // every service block strips better-auth's cookies on the way to the service
    const blocks = f.split(/\n\n/);
    expect(blocks).toHaveLength(9);
    for (const b of blocks) expect(b).toContain('header_up Cookie "(^|;\\s*)better-auth\\.[A-Za-z_]+=[^;]*" ""');
    // rdt-client, AIOStreams and Audiobookshelf: nothing but the cookie strip in front, their own login decides
    for (const [port, target] of [
      [6500, "rdtclient:6500"],
      [3000, "aiostreams:3000"],
      [13378, "audiobookshelf:13378"],
    ])
      expect(f).toContain(
        [
          `http://:${port} {`,
          `\treverse_proxy ${target} {`,
          `\t\t${STRIP}`,
          ...WHO.map((l) => `\t\t${l}`),
          "\t}",
          "}",
        ].join("\n"),
      );
    // Jellyfin and Seerr: their own login stays, /.loge/ goes to the panel with the service named by Caddy
    expect(f).toContain(
      "http://:8096 {\n\thandle /.loge/* {\n\t\treverse_proxy loge-panel:8080 {\n\t\t\theader_up X-Loge-Service jellyfin\n",
    );
    expect(f).not.toMatch(/http:\/\/:8096 \{[^}]*forward_auth/);
  });

  it("adds the sign-in page to the domain hosts, and leaves the panel's own host alone", () => {
    const f = byId(dom, "caddy")?.spec.env?.CADDYFILE ?? "";
    expect(f).toContain("watch.example.org {\n\tencode zstd gzip\n\thandle /.loge/* {");
    expect(f).toContain("header_up X-Loge-Service seerr");
    // the panel's own host keeps the panel's cookie (and gets the visitor's address like everyone)
    expect(f).toContain(
      [
        "loge.example.org {",
        "\tencode zstd gzip",
        "\treverse_proxy loge-panel:8080 {",
        ...WHO.map((l) => `\t\t${l}`),
        "\t}",
        "}",
      ].join("\n"),
    );
    expect(f).toContain("books.example.org {\n\tencode zstd gzip\n\treverse_proxy audiobookshelf:13378 {");
  });
});

describe("small helpers", () => {
  it("only opens paths on the same origin", () => {
    expect(safePath("/series/x?y=1")).toBe("/series/x?y=1");
    for (const bad of [undefined, "", "x", "//evil.example", "/\\evil", "/a b", "https://evil.example/"])
      expect(safePath(bad)).toBe("/");
  });

  it("reads host names", () => {
    expect(hostnameOf("192.168.1.5:8989")).toBe("192.168.1.5");
    expect(hostnameOf("[fd00::5]:8096")).toBe("[fd00::5]");
    expect(hostnameOf("nas.lan")).toBe("nas.lan");
    expect(hostnameOf(undefined)).toBeUndefined();
  });

  it("spends a code once, for one service and origin, within a minute", () => {
    let now = 0;
    const codes = new Codes(() => now);
    const a = codes.issue("admin", "jellyfin", "http://nas:8096");
    expect(codes.take(a, "jellyfin", "http://nas:8096")).toBe("admin");
    expect(codes.take(a, "jellyfin", "http://nas:8096")).toBeUndefined();
    const b = codes.issue("admin", "jellyfin", "http://nas:8096");
    expect(codes.take(b, "seerr", "http://nas:8096")).toBeUndefined();
    expect(codes.take(b, "jellyfin", "http://nas:8096")).toBeUndefined(); // a wrong try spends it
    const c = codes.issue("admin", "jellyfin", "http://nas:8096");
    expect(codes.take(c, "jellyfin", "http://evil:8096")).toBeUndefined();
    const d = codes.issue("admin", "jellyfin", "http://nas:8096");
    now = 61_000;
    expect(codes.take(d, "jellyfin", "http://nas:8096")).toBeUndefined();
  });
});

describe("panel: session check, Open links, sign-in page", () => {
  const fakeDocker = { listContainers: async () => [], inspect: async () => undefined } as unknown as Docker;
  const signIn: SignIn = {
    jellyfin: vi.fn(async () => ({ serverId: "srv", serverName: "Loge", userId: "u1", accessToken: "tok" })),
    seerr: vi.fn(async () => ["connect.sid=s%3Aabc; Path=/; HttpOnly; SameSite=Lax"]),
    app: vi.fn(async (service: string) => [`${service}Auth=abc; path=/; httponly; samesite=lax`]),
    player: vi.fn(async () => ({ code: "c".repeat(43) })),
  };
  let viaCaddy = true;
  let config: Config = lan;
  let app: Awaited<ReturnType<typeof createApp>>["app"];
  let session = "";
  const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers });
  const signin = (host: string, svcId: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request("/.loge/signin", {
      method: "POST",
      headers: {
        Host: host,
        Origin: `http://${host}`,
        "Content-Type": "application/json",
        "X-Loge-Service": svcId,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const device = { deviceId: "TW96aWxsYS81LjB8MTcwMDAwMDAwMDAwMA11", deviceName: "Firefox" };

  beforeAll(async () => {
    writeFileSync(join(dir, "loge.yaml"), stringify(raw));
    const made = await createApp(dir, fakeDocker, {
      fromCaddy: async () => viaCaddy,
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
    expect(session).toMatch(/^better-auth\.session_token=/);
  });

  it("lets Caddy through with a Loge session, sends a browser to sign in, refuses the rest", async () => {
    const fwd = { "X-Forwarded-Host": "nas:8989", "X-Forwarded-Uri": "/series/x", "X-Forwarded-Method": "GET" };
    const ok = await get("/api/sso/verify?service=sonarr", { ...fwd, Cookie: session });
    expect(ok.status).toBe(200);
    const page = await get("/api/sso/verify?service=sonarr", { ...fwd, Accept: "text/html,*/*" });
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe(
      `http://nas:8080/login?next=${encodeURIComponent("/api/open/sonarr?path=%2Fseries%2Fx")}`,
    );
    expect((await get("/api/sso/verify?service=sonarr", fwd)).status).toBe(401);
    expect(
      (await get("/api/sso/verify?service=sonarr", { ...fwd, Cookie: "better-auth.session_token=forged.sig" })).status,
    ).toBe(401);
    // a POST without a session is never redirected (the page would lose its body)
    expect(
      (await get("/api/sso/verify?service=sonarr", { ...fwd, Accept: "text/html", "X-Forwarded-Method": "POST" }))
        .status,
    ).toBe(401);
  });

  it("opens every service through the sign-in page on its own port", async () => {
    const noSession = await get("/api/open/radarr?path=/movie/1", { Host: "nas:8080" });
    expect(noSession.status).toBe(302);
    expect(noSession.headers.get("location")).toBe(
      `/login?next=${encodeURIComponent("/api/open/radarr?path=%2Fmovie%2F1")}`,
    );
    const radarr = await get("/api/open/radarr?path=/movie/1", { Host: "nas:8080", Cookie: session });
    expect(radarr.headers.get("location")).toMatch(
      /^http:\/\/nas:7878\/\.loge\/signin\?code=[\w-]{32}&path=%2Fmovie%2F1$/,
    );
    const jf = await get("/api/open/jellyfin", { Host: "nas:8080", Cookie: session });
    expect(jf.headers.get("location")).toMatch(/^http:\/\/nas:8096\/\.loge\/signin\?code=[\w-]{32}$/);
    expect((await get("/api/open/audiobookshelf", { Host: "nas:8080", Cookie: session })).status).toBe(404);
    expect((await get("/api/open/qbittorrent", { Host: "nas:8080", Cookie: session })).status).toBe(404);
  });

  it("serves the sign-in page only through Caddy", async () => {
    viaCaddy = false;
    expect((await get("/.loge/signin", { Host: "nas:8096", "X-Loge-Service": "jellyfin" })).status).toBe(403);
    viaCaddy = true;
    const p = await get("/.loge/signin", { Host: "nas:8096", "X-Loge-Service": "jellyfin" });
    expect(p.status).toBe(200);
    expect(await p.text()).toContain('data-service="jellyfin"');
    expect(p.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect((await get("/.loge/signin.js", { Host: "nas:8096", "X-Loge-Service": "jellyfin" })).status).toBe(200);
    // the *arr apps have one too (#27); the services Caddy only passes through do not
    const arr = await get("/.loge/signin", { Host: "nas:8989", "X-Loge-Service": "sonarr" });
    expect(await arr.text()).toContain('data-service="sonarr"');
    expect((await get("/.loge/signin", { Host: "nas:6500", "X-Loge-Service": "rdtclient" })).status).toBe(404);
    expect((await get("/.loge/signin", { Host: "nas:13378", "X-Loge-Service": "audiobookshelf" })).status).toBe(404);
  });

  /** Run the sign-in page's own script as a browser on `origin` would; returns where it sends the browser. */
  const runPage = async (search: string, service = "sonarr") => {
    const origin = "http://nas:8989";
    const script = await (await get("/.loge/signin.js", { Host: "nas:8989", "X-Loge-Service": service })).text();
    const storage = () => {
      const m = new Map<string, string>();
      return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
    };
    let sent: { deviceId: string } | undefined;
    const to = await new Promise<string>((resolve) =>
      runInNewContext(script, {
        URL,
        URLSearchParams,
        crypto,
        btoa,
        document: { documentElement: { dataset: { service } }, getElementById: () => ({}) },
        location: { origin, search, pathname: "/.loge/signin", replace: resolve },
        history: { replaceState: () => {} },
        navigator: { userAgent: `Mozilla/5.0 ${"x".repeat(400)}` },
        localStorage: storage(),
        sessionStorage: storage(),
        fetch: async (_url: string, init: { body: string }) => {
          sent = JSON.parse(init.body);
          return { ok: true, status: 200, json: async () => ({}) };
        },
      }),
    );
    return { to, deviceId: sent?.deviceId ?? "" };
  };

  it("never sends the browser to another site after the sign-in (#48)", async () => {
    for (const p of ["/%5Cevil.example", "//evil.example", "/%09/evil.example", "https://evil.example", "/%5C%5Cevil"])
      for (const key of ["path", "returnUrl"]) expect((await runPage(`?${key}=${p}`)).to, p).toBe("/");
    expect((await runPage("?path=%2Fmovie%2F1%3Fa%3Db")).to).toBe("/movie/1?a=b");
  });

  it("takes the long device ids of Jellyfin's web app, and makes a short one itself (#90)", async () => {
    const long = btoa(`${"M".repeat(250)}|1700000000000`).replaceAll("=", "1");
    expect(long.length).toBeGreaterThan(256);
    const ok = await signin("nas:8096", "jellyfin", { deviceId: long, deviceName: "Chrome" }, { Cookie: session });
    expect(ok.status).toBe(200);
    expect(signIn.jellyfin).toHaveBeenLastCalledWith("admin", { id: long, name: "Chrome" });
    const huge = { deviceId: "a".repeat(1025), deviceName: "Chrome" };
    expect((await signin("nas:8096", "jellyfin", huge, { Cookie: session })).status).toBe(400);
    const { deviceId } = await runPage("");
    expect(deviceId).toMatch(/^[0-9a-f]{48}$/);
    expect((await runPage("")).deviceId).not.toBe(deviceId);
  });

  it("signs the browser in to an *arr app and Bazarr with the app's own cookie, never without a Loge session", async () => {
    expect((await signin("nas:7878", "radarr", {})).status).toBe(401);
    expect(signIn.app).not.toHaveBeenCalled();
    expect((await signin("nas:7878", "radarr", {}, { Cookie: "better-auth.session_token=forged.sig" })).status).toBe(
      401,
    );
    expect((await signin("nas:7878", "radarr", {}, { Origin: "http://evil.example", Cookie: session })).status).toBe(
      403,
    );
    expect(signIn.app).not.toHaveBeenCalled();
    const r = await signin("nas:7878", "radarr", {}, { Cookie: session });
    expect(r.status).toBe(200);
    expect(r.headers.getSetCookie()).toEqual(["radarrAuth=abc; path=/; httponly; samesite=lax"]);
    // with the code from "Open" (a browser that came by another host name has no cookie here)
    const loc = (await get("/api/open/bazarr", { Host: "nas:8080", Cookie: session })).headers.get("location") ?? "";
    const code = new URL(loc).searchParams.get("code");
    expect((await signin("nas:7878", "radarr", { code })).status).toBe(401); // a code for Bazarr, on its origin
    const loc2 = (await get("/api/open/bazarr", { Host: "nas:8080", Cookie: session })).headers.get("location") ?? "";
    const b = await signin("nas:6767", "bazarr", { code: new URL(loc2).searchParams.get("code") });
    expect(b.status).toBe(200);
    expect(b.headers.getSetCookie()).toEqual(["bazarrAuth=abc; path=/; httponly; samesite=lax"]);
    // the app refused the login: said in words, no cookie
    vi.mocked(signIn.app).mockRejectedValueOnce(new Error("Radarr does not take the login for apps"));
    const bad = await signin("nas:7878", "radarr", {}, { Cookie: session });
    expect(bad.status).toBe(502);
    expect(bad.headers.getSetCookie()).toEqual([]);
  });

  it("logs in to the apps with the services' login, container to container", async () => {
    const seen: { url: string; body: string }[] = [];
    let good = true;
    let servicePw = "";
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => {
        body += d;
      });
      req.on("end", () => {
        seen.push({ url: req.url ?? "", body });
        const f = new URLSearchParams(body);
        const ok = good && f.get("username") === "admin" && f.get("password") === servicePw;
        if (req.url === "/login") {
          // Servarr: a redirect either way, back to the login page when the login failed
          res.writeHead(302, {
            Location: ok ? "/" : "/login?returnUrl=%2F&loginFailed=true",
            ...(ok ? { "Set-Cookie": "RadarrAuth=xyz; path=/; httponly; samesite=lax" } : {}),
          });
        } else if (req.url === "/api/system/account?action=login") {
          res.writeHead(ok ? 204 : 401, ok ? { "Set-Cookie": "session=abc; HttpOnly; Path=/" } : {});
        } else res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const ctx = { url: () => base, config: lan, secrets: new Secrets(new Store(dir), lan) };
    // the generated login of the services, never the panel's password
    servicePw = ctx.secrets.servicePassword();
    expect(servicePw).toMatch(/^[A-Za-z2-9]{20}$/);
    try {
      expect(await appLogin(ctx, "radarr")).toEqual(["RadarrAuth=xyz; path=/; httponly; samesite=lax"]);
      expect(new URLSearchParams(seen[0]?.body ?? "").get("rememberMe")).toBe("on");
      expect(await appLogin(ctx, "bazarr")).toEqual(["session=abc; HttpOnly; Path=/"]);
      good = false;
      await expect(appLogin(ctx, "radarr")).rejects.toThrow(/Radarr does not take the login for apps; run Apply/);
      await expect(appLogin(ctx, "bazarr")).rejects.toThrow(/Bazarr does not take the login for apps/);
    } finally {
      server.close();
    }
  });

  it("signs in to Jellyfin with a one-time code or the panel's own cookie, never without", async () => {
    const loc = (await get("/api/open/jellyfin", { Host: "nas:8080", Cookie: session })).headers.get("location") ?? "";
    const code = new URL(loc).searchParams.get("code");
    // another site's page
    expect((await signin("nas:8096", "jellyfin", { code, ...device }, { Origin: "http://evil.example" })).status).toBe(
      403,
    );
    // the code belongs to http://nas:8096
    const wrongHost = await signin("evil.example:8096", "jellyfin", { code, ...device });
    expect(wrongHost.status).toBe(401);
    // and was spent by that try
    const spent = await signin("nas:8096", "jellyfin", { code, ...device });
    expect(spent.status).toBe(401);
    expect(((await spent.json()) as { login: string }).login).toBe(
      `http://nas:8080/login?next=${encodeURIComponent("/api/open/jellyfin")}`,
    );

    const loc2 = (await get("/api/open/jellyfin", { Host: "nas:8080", Cookie: session })).headers.get("location") ?? "";
    const ok = await signin("nas:8096", "jellyfin", { code: new URL(loc2).searchParams.get("code"), ...device });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ serverId: "srv", serverName: "Loge", userId: "u1", accessToken: "tok" });
    expect(signIn.jellyfin).toHaveBeenLastCalledWith("admin", { id: device.deviceId, name: "Firefox" });

    // on the LAN the panel's cookie reaches Jellyfin's port too (one host name)
    expect((await signin("nas:8096", "jellyfin", device, { Cookie: session })).status).toBe(200);
    // a device id that would break Jellyfin's header
    expect(
      (await signin("nas:8096", "jellyfin", { deviceId: 'x", Token="y', deviceName: "x" }, { Cookie: session })).status,
    ).toBe(400);
  });

  it("hands Seerr's session cookie to the browser on Seerr's origin", async () => {
    const r = await signin("nas:5055", "seerr", {}, { Cookie: session });
    expect(r.status).toBe(200);
    expect(r.headers.getSetCookie()).toEqual(["connect.sid=s%3Aabc; Path=/; HttpOnly; SameSite=Lax"]);
    expect((await signin("nas:5055", "seerr", {})).status).toBe(401);
  });

  it("with an own domain: the code goes to the service's host, the sign-in back to the panel's host", async () => {
    config = dom;
    try {
      const jf = await get("/api/open/jellyfin", {
        Host: "loge.example.org",
        "X-Forwarded-Proto": "https",
        Cookie: session,
      });
      const loc = jf.headers.get("location") ?? "";
      expect(loc).toMatch(/^https:\/\/watch\.example\.org\/\.loge\/signin\?code=/);
      const code = new URL(loc).searchParams.get("code");
      const h = { "X-Forwarded-Proto": "https", Origin: "https://watch.example.org" };
      expect((await signin("watch.example.org", "jellyfin", { code, ...device }, h)).status).toBe(200);
      const again = await signin("watch.example.org", "jellyfin", { code, ...device }, h);
      expect(((await again.json()) as { login: string }).login).toBe(
        `https://loge.example.org/login?next=${encodeURIComponent("/api/open/jellyfin")}`,
      );
    } finally {
      config = lan;
    }
  });
});
