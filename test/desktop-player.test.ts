// Loge Desktop's way to its own player: a real `loge player` on loopback next to a small Jellyfin, and the host that
// sends it its settings and signs the browser in.
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { Secrets } from "../src/ctx.ts";
import { DESKTOP_USER, ensureConfig } from "../src/desktop/config.ts";
import { createHost } from "../src/desktop/host.ts";
import { dirs } from "../src/desktop/paths.ts";
import { HOST } from "../src/desktop/ports.ts";
import type { Supervisor } from "../src/desktop/supervisor.ts";
import { runPlayer } from "../src/player/server.ts";
import { Store } from "../src/secrets.ts";
import { connect, internalUrl, settingsFor, TOKEN } from "../src/wire/player.ts";

const USER = { Id: "a".repeat(32), Name: DESKTOP_USER, Policy: { IsAdministrator: true, IsDisabled: false } };
const PANEL = "http://127.0.0.1:28080";

const freePort = async () => {
  const s = createServer().listen(0, HOST);
  await once(s, "listening");
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
};

describe("Loge Desktop's player", () => {
  const d = dirs({ LOGE_DESKTOP_DATA: mkdtempSync(join(tmpdir(), "loge-desktop-player-")) });
  const store = new Store(d.data);
  const states: Record<string, { state: string; since: number; note?: string }> = {};
  let sessions = 0;
  const jellyfin = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    const answer =
      path === "/QuickConnect/Initiate"
        ? { Secret: "s", Code: "123456" }
        : path === "/Users/AuthenticateWithQuickConnect"
          ? { AccessToken: String(++sessions).padStart(32, "0"), User: USER }
          : path === "/Users"
            ? [USER]
            : path === "/Users/Me"
              ? USER
              : {};
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
  });
  let host: ReturnType<typeof createHost>;
  let player: Awaited<ReturnType<typeof runPlayer>>;
  let base: string;
  const config = () => loadConfig(join(d.data, "loge.yaml"));
  const ctx = () => host.ctx(config(), () => {});

  beforeAll(async () => {
    ensureConfig(d.data);
    store.setSecret("jellyfin.apikey", "k".repeat(32));
    jellyfin.listen(0, HOST);
    await once(jellyfin, "listening");
    const dist = join(d.data, "dist");
    mkdirSync(dist);
    writeFileSync(join(dist, "index.html"), '<!doctype html><html lang="en"><title>player</title></html>');
    const ports = {
      panel: 28080,
      jellyfin: (jellyfin.address() as AddressInfo).port,
      aiostreams: 28300,
      player: await freePort(),
      playerInternal: await freePort(),
    };
    base = `http://${HOST}:${ports.player}`;
    for (const id of ["jellyfin", "aiostreams", "player"]) states[id] = { state: "running", since: 0 };
    host = createHost({
      dirs: d,
      store,
      ports,
      supervisor: { status: (id: string) => states[id] } as unknown as Supervisor,
      quit: () => {},
      redeem: async () => undefined,
      reopen: () => {},
      updates: {} as never,
    });
    player = await runPlayer({
      LOGE_PLAYER_HOST: HOST,
      LOGE_PLAYER_PORT: String(ports.player),
      LOGE_PLAYER_INTERNAL_PORT: String(ports.playerInternal),
      LOGE_PLAYER_DATA: join(d.data, "player"),
      LOGE_PLAYER_TOKEN: new Secrets(store, config()).get(TOKEN, () => "t".repeat(64)),
      LOGE_PLAYER_DIST: dist,
      LOGE_PLAYER_PANEL: PANEL,
    });
  });
  afterAll(async () => {
    await player.close();
    jellyfin.close();
  });

  it("tells its pages the edition and where the settings are", async () => {
    for (const path of ["/", "/index.html"]) {
      const page = await fetch(`${base}${path}`);
      expect(await page.text(), path).toContain(`<html data-edition="desktop" data-panel="${PANEL}" lang="en">`);
      expect(page.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("answers to its own address only, before it has settings too", async () => {
    const status = (Host: string) =>
      new Promise<number | undefined>((resolve, reject) =>
        request(`${base}/api/health/live`, { headers: { Host } }, (r) => {
          r.resume();
          resolve(r.statusCode);
        })
          .on("error", reject)
          .end(),
      );
    const { port } = new URL(base);
    expect(await status(`${HOST}:${port}`)).toBe(200);
    for (const h of ["evil.example", `evil.example:${port}`, `localhost:${port}`]) expect(await status(h), h).toBe(421);
  });

  it("says what it waits for, and what does not run", async () => {
    const watch = () => host.watch(DESKTOP_USER, {});
    states.player = { state: "starting", since: 0 };
    expect(await watch()).toEqual({ waits: "The player is starting" });
    states.player = { state: "failed", since: 0, note: "ended with code 1" };
    await expect(watch()).rejects.toThrow("The player is not running: ended with code 1");
    states.player = { state: "running", since: 0 };
    states.jellyfin = { state: "starting", since: 0 };
    expect(await watch()).toEqual({ waits: "Jellyfin is starting" });
    states.jellyfin = { state: "running", since: 0 };
    expect(sessions).toBe(0);
  });

  it("gets its settings once: a second Apply changes nothing", async () => {
    const c = await ctx();
    const s = settingsFor(c);
    expect(s.jellyfin.url).toBe(c.url("jellyfin"));
    expect(internalUrl(c)).toBe(c.native?.playerInternal);
    // nothing here for requests, and one account only
    expect(s).toMatchObject({ seerr: null, profiles: [], trustedProxies: [] });
    expect(s.features).not.toContain("requests");
    // the film is on this computer already
    expect(s.downloads.maxBytes).toBe(0);
    expect(await connect(c)).toMatchObject({ status: "done" });
    expect(await connect(await ctx())).toMatchObject({ status: "ok" });
  });

  it("signs the browser in with a one-time code, and leaves a session that still works alone", async () => {
    const to = await host.watch(DESKTOP_USER, {});
    if (!("url" in to)) throw new Error("ready by now");
    const url = new URL(to.url);
    expect(url.origin + url.pathname).toBe(`${base}/auth/handoff`);
    // in the fragment: it stays out of logs and the Referer
    expect(url.search).toBe("");
    const code = new URLSearchParams(url.hash.slice(1)).get("code");
    const redeem = () =>
      fetch(`${base}/api/auth/handoff`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base },
        body: JSON.stringify({ code }),
      });
    const r = await redeem();
    expect(r.status).toBe(200);
    expect((await redeem()).status).toBe(401);
    const [name, value] = (r.headers.getSetCookie()[0] ?? "").split(";")[0]?.split("=") ?? [];
    // two installs on this computer share the browser's cookies: each has a name of its own
    expect(name).toMatch(/^loge-player-[0-9a-f]{12}$/);
    if (!name) throw new Error("no cookie");
    expect(await host.watch(DESKTOP_USER, { [name]: decodeURIComponent(value ?? "") })).toEqual({ url: `${base}/` });
    expect(sessions).toBe(1);
    // not a session, or one of before a reset
    expect(await host.watch(DESKTOP_USER, { [name]: "x" })).toHaveProperty("url", expect.stringContaining("#code="));
    expect(sessions).toBe(2);
  });

  it("has Jellyfin's address of today before it is opened, without waiting for a run", async () => {
    // as after an update in which Jellyfin's port moved
    const c = await ctx();
    const stale = { ...settingsFor(c), jellyfin: { url: "http://127.0.0.1:1" } };
    const put = await fetch(`${internalUrl(c)}/internal/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${c.secrets.get(TOKEN)}` },
      body: JSON.stringify(stale),
    });
    expect(put.status).toBe(200);
    expect(await host.watch(DESKTOP_USER, {})).toHaveProperty("url");
    expect(await connect(await ctx())).toMatchObject({ status: "ok" });
  });
});
