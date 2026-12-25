// The ways to a server for Loge's apps (docs/player.md §2.4.3, §2.4.4): the list, the question who is there before a
// token goes over plain http, strangers that call themselves this server, and the code in the panel.
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addressesResult, findAddresses, known, refreshHome } from "../src/addresses.ts";
import { parseConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import { setHostForTest } from "../src/discovery.ts";
import type { Docker } from "../src/docker.ts";
import { setOwnImageForTest } from "../src/own-image.ts";
import { createApp } from "../src/panel/server.ts";
import { appLink, plainOrigin, readAppLink } from "../src/player/app-link.ts";
import { type Address, AppSignInSchema, PlayerSettingsSchema } from "../src/player/contracts.ts";
import { proofKey, proofOf } from "../src/player/proof.ts";
import { serverId } from "../src/player/server-id.ts";
import { jobs } from "../src/plugins/index.ts";
import { Store } from "../src/secrets.ts";
import { OWNED_KEY } from "../src/tailscale.ts";
import { ADDRESSES, SESSION, settingsFor, TOKEN as TOKEN_KEY } from "../src/wire/player.ts";
import { AppClient } from "./fakes/app-client.ts";
import { harness, TOKEN, testSettings, USERS } from "./fakes/jellyfin.ts";

type Harness = ReturnType<typeof harness>;
process.env.NODE_ENV = "production";

const HOME = "http://192.168.1.10:8090";
const TAILNET = "https://loge-test.tail1234.ts.net:7443";
const LIST: Address[] = [
  { kind: "home", url: HOME },
  { kind: "tailnet", url: TAILNET },
];
const PHONE = "192.168.1.20";
const CHALLENGE = "c".repeat(43);
const ID = serverId(testSettings().session.secret);

const headers = { "Content-Type": "application/json" };
async function signIn(h: Harness) {
  const { name: username, password } = USERS.ada;
  const res = await h.request(
    "/api/auth/login",
    { method: "POST", headers, body: JSON.stringify({ client: "app", username, password }) },
    { peer: PHONE },
  );
  return AppSignInSchema.parse(await res.json());
}
const ask = (
  h: Harness,
  device: string,
  o: { origin?: string; peer?: string; headers?: Record<string, string>; challenge?: string } = {},
) =>
  h.request(
    `${o.origin ?? HOME}/api/auth/proof`,
    {
      method: "POST",
      headers: { ...headers, ...o.headers },
      body: JSON.stringify({ device, challenge: o.challenge ?? CHALLENGE }),
    },
    { peer: o.peer ?? PHONE },
  );
const refusal = async (res: Response) => [res.status, ((await res.json()) as { detail?: string }).detail];

describe("the list of addresses", () => {
  it("is for who is signed in, and new with the next look", async () => {
    const h = harness({ addresses: LIST });
    expect((await h.get("/api/addresses")).status).toBe(401);
    expect(await (await h.get("/api/health")).text()).not.toMatch(/ts\.net|192\.168/);
    expect(await (await h.get("/api/config")).text()).not.toMatch(/ts\.net|192\.168/);
    const { token } = await signIn(h);
    const read = async () =>
      (await h.request("/api/addresses", { headers: { Authorization: `Bearer ${token}` } }, { peer: PHONE })).json();
    expect(await read()).toEqual({ serverId: ID, addresses: LIST });
    h.player.settings.save(testSettings({ addresses: LIST.slice(0, 1) }));
    expect(await read()).toEqual({ serverId: ID, addresses: LIST.slice(0, 1) });
  });

  it("settings from before are still good", () => {
    const { addresses: _, ...before } = testSettings();
    expect(PlayerSettingsSchema.parse(before).addresses).toEqual([]);
  });
});

describe("the proof", () => {
  it("is what the contract says", () => {
    // the example in docs/player.md §2.4.3, for the native apps to check theirs against
    const key = proofKey(`loge_app_${"A".repeat(43)}`);
    expect(key.toString("hex")).toBe("54c85a126553325fa1487dd29387b7e34c10a611a3413b19d4ccac85fb443f48");
    expect(proofOf(key, { origin: HOME, device: "abcdefghijklmnop", challenge: "B".repeat(43) })).toBe(
      "2rdBchSGlQt-t0npJ4lk0FR9SGZdx5jmQA2GgSYZ610",
    );
  });

  it("answers a device that is signed in, at this address only", async () => {
    const h = harness({ addresses: LIST });
    const { token, device } = await signIn(h);
    const res = await ask(h, device.id);
    expect(res.status).toBe(200);
    const { proof } = (await res.json()) as { proof: string };
    expect(proof).toBe(proofOf(proofKey(token), { origin: HOME, device: device.id, challenge: CHALLENGE }));
    // not good for another question, address or device
    for (const other of [{ origin: "http://192.168.1.66:8090" }, { device: "x" }, { challenge: "d".repeat(43) }])
      expect(proofOf(proofKey(token), { origin: HOME, device: device.id, challenge: CHALLENGE, ...other })).not.toBe(
        proof,
      );
    // the token is nowhere in it, and in no log
    expect(proof).not.toContain(token.slice(9, 20));
    expect(h.log.lines.join("\n")).not.toContain(proof);
  });

  it("says that it does not know the device, which is no 401", async () => {
    const h = harness({ addresses: LIST });
    const { token, device } = await signIn(h);
    expect(await refusal(await ask(h, "nobody"))).toEqual([404, "device"]);
    await h.request(
      `/api/auth/devices/${device.id}`,
      { method: "DELETE", headers: { ...headers, Authorization: `Bearer ${token}` }, body: "{}" },
      { peer: PHONE },
    );
    expect(await refusal(await ask(h, device.id))).toEqual([404, "device"]);
  });

  it("is refused on every way that does not come straight from home", async () => {
    const direct = [403, "not-direct"];
    const h = harness({ addresses: LIST });
    const { device } = await signIn(h);
    // from the internet, from the tailnet, through a proxy that says so
    for (const peer of ["203.0.113.5", "100.101.102.103", "fd7a:115c:a1e0::9"])
      expect(await refusal(await ask(h, device.id, { peer })), peer).toEqual(direct);
    for (const name of ["X-Loge-Proxied", "Forwarded", "X-Real-IP", "X-Forwarded-For", "CF-Connecting-IP"])
      expect(await refusal(await ask(h, device.id, { headers: { [name]: "192.168.1.20" } })), name).toEqual(direct);

    // behind Loge's Caddy: the domain and the tailnet name are https, whatever `Host` says
    const caddy = harness({ addresses: LIST, trustedProxies: ["172.18.0.2"] });
    const mine = (await signIn(caddy)).device.id;
    const via = (proto: string, from = PHONE) =>
      ask(caddy, mine, { peer: "172.18.0.2", headers: { "X-Forwarded-For": from, "X-Forwarded-Proto": proto } });
    expect((await via("http")).status).toBe(200);
    expect(await refusal(await via("https"))).toEqual(direct);
    expect(await refusal(await via("http", "203.0.113.5"))).toEqual(direct);
    // a proxy the owner named, which does not say for whom it asks
    expect(await refusal(await ask(caddy, mine, { peer: "172.18.0.2" }))).toEqual(direct);
  });

  it("is not given under an address that is not this server's", async () => {
    const h = harness({ addresses: LIST });
    const { device } = await signIn(h);
    // what another device at home would send when it passes the question on
    for (const origin of ["http://192.168.1.66:8090", "http://loge.lan:8090", "http://192.168.1.10"])
      expect(await refusal(await ask(h, device.id, { origin })), origin).toEqual([403, "address"]);
    // Loge does not know its own address (Docker Desktop): then the address asked is in the proof, and no more than that
    const unknown = harness({ addresses: [] });
    expect((await ask(unknown, (await signIn(unknown)).device.id)).status).toBe(200);
  });

  it("is not for web pages, and not without end", async () => {
    const h = harness({ addresses: LIST });
    const { device } = await signIn(h);
    for (const [name, value] of [
      ["Origin", "http://evil.example"],
      ["Sec-Fetch-Site", "cross-site"],
    ] as const)
      expect((await ask(h, device.id, { headers: { [name]: value } })).status, name).toBe(403);
    expect((await ask(h, device.id, { challenge: "short" })).status).toBe(400);
    let last = 0;
    for (let i = 0; i < 130; i++) last = (await ask(h, device.id)).status;
    expect(last).toBe(429);
    h.advance(61_000);
    expect((await ask(h, device.id)).status).toBe(200);
  });
});

describe("a stranger that calls itself this server", () => {
  const open: Server[] = [];
  afterEach(() => {
    for (const s of open.splice(0)) {
      s.closeAllConnections();
      s.close();
    }
  });
  const listen = async (s: Server) => {
    open.push(s);
    if (!s.listening) await once(s, "listening");
    const a = s.address();
    if (!a || typeof a === "string") throw new Error("no port");
    return a.port;
  };

  /** A real server and an app that is signed in to it, over real connections. */
  async function household() {
    const h = harness({ addresses: [] });
    const port = await listen(serve({ fetch: h.player.app.fetch, port: 0, hostname: "127.0.0.1" }) as Server);
    const home = `http://127.0.0.1:${port}`;
    h.player.settings.save(testSettings({ addresses: [{ kind: "home", url: home }] }));
    const app = new AppClient();
    await app.signIn(home, USERS.ada.name, USERS.ada.password);
    expect(app.addresses).toEqual([{ kind: "home", url: home }]);
    return { h, app, home, port };
  }

  /** It has the public id, and answers the question with what `proof` gives it. Everything it hears is kept. */
  async function stranger(id: string, proof: (body: string, req: IncomingMessage) => Promise<[number, string]>) {
    const heard: string[] = [];
    const s = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", async () => {
        const body = Buffer.concat(chunks).toString();
        heard.push(`${req.method} ${req.url} ${JSON.stringify(req.headers)} ${body}`);
        const [status, text] =
          req.url === "/api/health"
            ? [200, JSON.stringify({ ok: true, configured: true, jellyfin: true, serverId: id, apiVersion: 1 })]
            : req.url === "/api/auth/proof"
              ? await proof(body, req)
              : [200, "{}"];
        res.writeHead(status, headers).end(text);
      });
    }).listen(0, "127.0.0.1");
    return { url: `http://127.0.0.1:${await listen(s)}`, heard };
  }

  it("gets no token, whatever it answers", async () => {
    const { app, home, port } = await household();
    expect(await app.look()).toBe(home);
    expect((await app.get("/api/auth/me")).status).toBe(200);

    /** Passes the question on to the real server, with the headers it likes. */
    const relay = (over: Record<string, string>) => async (body: string) => {
      const res = await fetch(`${home}/api/auth/proof`, { method: "POST", headers: { ...headers, ...over }, body });
      return [res.status, await res.text()] as [number, string];
    };
    /** The same with a `Host` of its choice, which fetch does not allow. */
    const asked =
      (host: string, version = "1.1") =>
      async (body: string) => {
        const c = connect(port, "127.0.0.1");
        const chunks: Buffer[] = [];
        c.on("data", (d: Buffer) => chunks.push(d));
        c.write(
          `POST /api/auth/proof HTTP/${version}\r\nHost: ${host}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
        );
        await once(c, "close");
        const text = Buffer.concat(chunks).toString();
        return [Number(text.split(" ")[1]), text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)] as [
          number,
          string,
        ];
      };
    let own = "";
    const answers: Record<string, (body: string) => Promise<[number, string]>> = {
      "makes one up": async () => [200, JSON.stringify({ proof: "x".repeat(43) })],
      "says it is too old for this": async () => [404, JSON.stringify({ error: "not-found" })],
      "says the device is signed out": async () => [401, JSON.stringify({ error: "unauthorized" })],
      "says yes without one": async () => [200, "{}"],
      "sends the app elsewhere": async () => [302, ""],
      "passes the question on": relay({}),
      "passes it on under its own address": (body) => asked(own)(body),
      // what a reverse proxy makes of it that says nothing about itself
      "passes it on through a proxy": (body) => asked(`127.0.0.1:${port}`, "1.0")(body),
    };
    for (const [what, answer] of Object.entries(answers)) {
      const s = await stranger(app.serverId, answer);
      own = s.url.slice("http://".length);
      app.addresses = [{ kind: "home", url: s.url }];
      expect(await app.look(), what).toBeNull();
      expect(s.heard.length, what).toBe(2);
      expect(s.heard.join("\n"), what).not.toMatch(/loge_app_|authorization/i);
      // the real one is still found, by the search at home, and the token was never lost
      expect(await app.look([home]), what).toBe(home);
      expect((await app.get("/api/auth/me")).status, what).toBe(200);
      expect(s.heard.join("\n"), what).not.toMatch(/loge_app_|authorization/i);
    }
  });

  it("the way goes from home to the tailnet and back, and an https address nobody listed is not asked", async () => {
    const h = harness({ addresses: LIST });
    const asked: string[] = [];
    let here = "home";
    const app = new AppClient(async (url, init) => {
      asked.push(url);
      const at = new URL(url);
      if (at.protocol === "http:")
        return here === "home" ? h.request(url, init, { peer: PHONE }) : Promise.reject(new TypeError("no route"));
      return at.origin === TAILNET ? h.request(url, init) : Promise.reject(new TypeError("no such name"));
    });
    await app.signIn(HOME, USERS.ada.name, USERS.ada.password);
    expect(await app.look()).toBe(HOME);
    here = "away";
    expect(await app.look(["https://evil.example"])).toBe(TAILNET);
    expect((await app.get("/api/auth/me")).status).toBe(200);
    here = "home";
    expect(await app.look()).toBe(HOME);
    expect(asked.some((u) => u.includes("evil.example"))).toBe(false);
  });
});

describe("what Loge knows about its addresses", () => {
  const raw = {
    version: 1,
    storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
    mode: "download",
    plugins: ["core", "player"],
    admin: { user: "admin" },
  };
  const ports = { 7443: "http://127.0.0.1:48090" };
  const owned = { name: "loge-test.tail1234.ts.net", entries: ports };
  afterEach(() => {
    vi.unstubAllGlobals();
    setHostForTest(null);
    setOwnImageForTest(undefined);
  });

  function setup(access: object, o: { search?: object; player?: number } = {}) {
    setHostForTest(undefined);
    const config = parseConfig({ ...raw, access });
    const store = new Store(mkdtempSync(join(tmpdir(), "loge-addresses-")));
    const secrets = new Secrets(store, config);
    secrets.set(TOKEN_KEY, TOKEN);
    const sent: Address[][] = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => {
      if (init?.method !== "PUT") return Response.json({ hash: null });
      sent.push(PlayerSettingsSchema.parse(JSON.parse(String(init.body))).addresses);
      return Response.json({ hash: "x" }, { status: o.player ?? 200 });
    });
    const docker = {
      info: async () => ({}),
      inspect: async () => (o.search ? { Id: "x", State: { Running: true } } : undefined),
      exec: async () => ({ code: 0, output: JSON.stringify(o.search) }),
    } as unknown as Docker;
    const ctx = { config, store, secrets, docker, log: () => {}, url: () => "http://player:8090" } as unknown as Ctx;
    return { ctx, store, sent };
  }
  const lan = (ip: string | null) => async () => ip;

  it("names what is set up, best first", async () => {
    const home = setup({ mode: "lan" });
    expect(await findAddresses(home.ctx, lan("192.168.1.10"))).toEqual([{ kind: "home", url: HOME }]);
    // asked for in loge.yaml, and not published (yet, or because the port is taken)
    const ts = setup({ mode: "tailscale" });
    expect(await findAddresses(ts.ctx, lan("192.168.1.10"))).toEqual([{ kind: "home", url: HOME }]);
    ts.store.set(OWNED_KEY, { ...owned, entries: { 443: "http://127.0.0.1:48096" } });
    expect(await findAddresses(ts.ctx, lan("192.168.1.10"))).toEqual([{ kind: "home", url: HOME }]);
    ts.store.set(OWNED_KEY, owned);
    expect(await findAddresses(ts.ctx, lan("192.168.1.10"))).toEqual(LIST);
    const domain = setup({ mode: "domain", domain: "example.org" });
    expect(await findAddresses(domain.ctx, lan(null))).toEqual([{ kind: "domain", url: "https://play.example.org" }]);
    // every network card the search at home speaks on
    const cards = setup({ mode: "lan" }, { search: { state: "on", addresses: ["192.168.20.10", "192.168.1.10"] } });
    expect((await findAddresses(cards.ctx, lan(null))).map((a) => a.url)).toEqual([HOME, "http://192.168.20.10:8090"]);
  });

  it("names no address that is not at home, nor the one of Docker's own machine", async () => {
    const { ctx } = setup({ mode: "lan" });
    for (const ip of ["203.0.113.5", "100.64.0.7", "127.0.0.1", "169.254.1.1"])
      expect(await findAddresses(ctx, lan(ip)), ip).toEqual([]);
    setHostForTest("Docker Desktop …");
    expect(await findAddresses(ctx, lan("192.168.65.3"))).toEqual([]);
  });

  it("a run tells the player once, and a second one changes nothing", async () => {
    const { ctx, store, sent } = setup({ mode: "tailscale" });
    store.set(OWNED_KEY, owned);
    expect(await addressesResult(ctx, lan("192.168.1.10"))).toMatchObject({ status: "done", detail: /7443/ });
    expect(sent).toEqual([LIST]);
    expect(await addressesResult(ctx, lan("192.168.1.10"))).toMatchObject({ status: "ok" });
    // a busy Docker has no answer: the address stays
    expect(await addressesResult(ctx, lan(null))).toMatchObject({ status: "ok" });
    expect(known(store)).toEqual(LIST);
    expect(settingsFor(ctx).addresses).toEqual(LIST);
    expect(settingsFor({ ...ctx, native: {} as never }).addresses).toEqual([]);
  });

  it("a new address from the router is passed on between two runs, and nothing else", async () => {
    const { ctx, store, sent } = setup({ mode: "lan" });
    store.set(ADDRESSES, LIST);
    expect(await refreshHome(ctx, lan(null))).toMatchObject({ status: "ok" });
    expect(await refreshHome(ctx, lan("192.168.1.10"))).toMatchObject({ status: "ok" });
    expect(sent).toEqual([]);
    expect(await refreshHome(ctx, lan("192.168.1.11"))).toMatchObject({ status: "done" });
    expect(sent.at(-1)).toEqual([{ kind: "home", url: "http://192.168.1.11:8090" }, LIST[1]]);
  });

  it("a player that does not take the list gets it with the next try", async () => {
    const { ctx, store } = setup({ mode: "lan" }, { player: 500 });
    expect(await addressesResult(ctx, lan("192.168.1.10"))).toMatchObject({ status: "failed" });
    expect(known(store)).toEqual([]);
  });

  it("the job is there with the player, and not on Loge Desktop", () => {
    const { ctx } = setup({ mode: "lan" });
    const listed = () => jobs(ctx.config).some((j) => j.id === "player-addresses");
    setOwnImageForTest("example/loge:1");
    expect(listed()).toBe(true);
    setOwnImageForTest(undefined);
    expect(listed()).toBe(false);
  });

  it("the panel gives the addresses to its own user only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-app-code-"));
    const { app, store, auth } = await createApp(dir, { listContainers: async () => [] } as unknown as Docker);
    const H = { ...headers, Host: "panel.test", Origin: "http://panel.test" };
    const post = (path: string, body: unknown, cookie = "", method = "POST", more = {}) =>
      app.request(path, { method, headers: { ...H, Cookie: cookie, ...more }, body: JSON.stringify(body) });
    const cookieOf = (r: Response) =>
      r.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
    const setupCookie = cookieOf(await post("/api/setup/token", { token: auth.token() }));
    const admin = await post("/api/setup/admin", { user: "admin", password: "correct horse" }, setupCookie);
    const me = { Cookie: cookieOf(admin), "X-Loge-Token": ((await admin.json()) as { apiToken: string }).apiToken };
    const code = async (h: Record<string, string>) => app.request("/api/access/app", { headers: { ...H, ...h } });
    expect((await code({})).status).toBe(401);
    expect(await (await code(me)).json()).toBeNull();
    const { version: _v, admin: _a, ...sections } = raw;
    expect((await post("/api/config", sections, me.Cookie, "PUT", me)).status).toBe(200);
    const secret = store.secret(SESSION, () => "s".repeat(64));
    store.set(ADDRESSES, LIST);
    const text = await (await code(me)).text();
    expect(JSON.parse(text)).toEqual({ serverId: serverId(secret), addresses: LIST });
    expect(text).not.toContain(secret);
  });
});

describe("the code in the panel", () => {
  it("is an address a camera opens, with the rest behind the #", () => {
    const link = appLink(ID, [HOME, TAILNET, HOME]) ?? "";
    expect(link).toBe(`${HOME}/#loge=1&id=${ID}&at=${TAILNET}`);
    const u = new URL(link);
    expect([u.origin, u.pathname, u.search]).toEqual([HOME, "/", ""]);
    expect(readAppLink(link)).toEqual({ serverId: ID, addresses: [HOME, TAILNET] });
    // written by somebody who escapes everything
    expect(readAppLink(`${HOME}/#loge=1&id=${ID}&at=${encodeURIComponent(TAILNET)}`)?.addresses).toEqual([
      HOME,
      TAILNET,
    ]);
    expect(appLink(ID, [])).toBeNull();
  });

  it("takes no address an app must not use, and no other code", () => {
    for (const bad of [
      "http://example.org:8090",
      "http://203.0.113.5:8090",
      "http://192.168.1.10.example.org",
      "http://user:pw@192.168.1.10",
      "https://example.org/path",
      "ftp://192.168.1.10",
      "javascript:alert(1)",
      "",
    ]) {
      expect(plainOrigin(bad), bad).toBeNull();
      expect(readAppLink(`${HOME}/#loge=1&id=${ID}&at=${bad}`), bad).toBeNull();
    }
    for (const code of [
      "https://example.org/",
      `${HOME}/#id=${ID}`,
      `${HOME}/#loge=2&id=${ID}`,
      `${HOME}/#loge=1&id=x`,
      "WIFI:S:home;;",
    ])
      expect(readAppLink(code), code).toBeNull();
  });
});
