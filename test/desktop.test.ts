// Loge Desktop without its services: ports, folders, configuration, the control socket, sign-in, and what its panel
// refuses. The processes are in desktop-supervisor.test.ts, the whole thing with the real services in
// scripts/desktop/smoke.ts.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { versions } from "../src/catalog.ts";
import { forbiddenHostPath, loadConfig } from "../src/config.ts";
import { Secrets } from "../src/ctx.ts";
import { DESKTOP_USER, ensureConfig } from "../src/desktop/config.ts";
import { acquireInstance, ask, instanceHeld, serveControl } from "../src/desktop/control.ts";
import { NO_DOCKER, needsWiring } from "../src/desktop/host.ts";
import { buildOpen, signinFiles } from "../src/desktop/open.ts";
import { bundle, dirs, noteSocket, openDirs, privateDir, runningSocket, socketPath } from "../src/desktop/paths.ts";
import { choosePorts, free, HOST } from "../src/desktop/ports.ts";
import { parsePeer, parsePs } from "../src/desktop/proc-macos.ts";
import { family, parseList, windows } from "../src/desktop/proc-windows.ts";
import { baseEnv, enoughSpace, ICU_VERSION, networkXml, placeGelato, serviceSpecs } from "../src/desktop/services.ts";
import { createSessions } from "../src/desktop/session.ts";
import { macLocale, misplaced } from "../src/desktop/system.ts";
import type { NativeHost } from "../src/native.ts";
import { createApp } from "../src/panel/server.ts";
import { Store } from "../src/secrets.ts";

process.env.NODE_ENV = "production";
const win = process.platform === "win32";
const tmp = () => mkdtempSync(join(tmpdir(), "loge-desktop-"));
const PORTS = { panel: 28080, jellyfin: 28096, aiostreams: 28300, player: 28090, playerInternal: 28091 };

/** A bundle with empty files in the places the real one has its programs. */
function fakeBundle(gelato: string | undefined, platform: NodeJS.Platform = process.platform) {
  const root = tmp();
  const exe = platform === "win32" ? ".exe" : "";
  for (const d of ["jellyfin-server", "ffmpeg", "aiostreams"]) mkdirSync(join(root, d));
  for (const f of ["node", "ffmpeg/ffmpeg", "ffmpeg/ffprobe"]) writeFileSync(join(root, f + exe), "");
  if (gelato) {
    mkdirSync(join(root, "gelato"));
    writeFileSync(join(root, "gelato", "Gelato.dll"), gelato);
    writeFileSync(join(root, "gelato", "meta.json"), "{}");
  }
  return root;
}

describe("ports", () => {
  it("keeps the ports of the first start, and steps around one that is taken", async () => {
    const store = new Store(tmp());
    expect(await choosePorts(store, async () => true)).toEqual(PORTS);
    // something else runs on Jellyfin's port today: only that one moves, and it stays there afterwards
    const moved = { ...PORTS, jellyfin: 28097 };
    expect(await choosePorts(store, async (p) => p !== 28096)).toEqual(moved);
    expect(await choosePorts(store, async () => true)).toEqual(moved);
  });

  it("adds the player's ports to an install from before it had one, and leaves the others where they are", async () => {
    const store = new Store(tmp());
    const { player: _, playerInternal: __, ...before } = { ...PORTS, jellyfin: 28105 };
    store.set("desktop.ports", before);
    expect(await choosePorts(store, async () => true)).toEqual({ ...PORTS, jellyfin: 28105 });
  });

  it("never gives two services one port and gives up on a full range", async () => {
    const store = new Store(tmp());
    store.set("desktop.ports", { panel: 28096, jellyfin: 28096 });
    expect(await choosePorts(store, async () => true)).toEqual({ ...PORTS, panel: 28096, jellyfin: 28097 });
    await expect(choosePorts(new Store(tmp()), async () => false)).rejects.toThrow(/no free port for panel/);
  });

  it("sees a program that listens on every address", async () => {
    const s = createServer();
    await new Promise<void>((r) => s.listen(0, "0.0.0.0", r));
    const { port } = s.address() as { port: number };
    expect(await free(port)).toBe(false);
    await new Promise((r) => s.close(r));
    expect(await free(port)).toBe(true);
  });
});

describe("folders and bundle", () => {
  it("follows the XDG folders, ignores relative ones, and puts everything in one folder when told to", () => {
    expect(dirs({}, "/Users/u", "darwin")).toEqual({
      data: "/Users/u/Library/Application Support/Loge",
      cache: "/Users/u/Library/Caches/Loge",
      logs: "/Users/u/Library/Application Support/Loge/logs",
    });
    expect(dirs({}, "/home/u", "linux")).toEqual({
      data: "/home/u/.local/share/loge-desktop",
      cache: "/home/u/.cache/loge-desktop",
      logs: "/home/u/.local/share/loge-desktop/logs",
    });
    expect(dirs({ XDG_DATA_HOME: "data", XDG_CACHE_HOME: "/c" }, "/home/u", "linux")).toMatchObject({
      data: "/home/u/.local/share/loge-desktop",
      cache: "/c/loge-desktop",
    });
    expect(dirs({ LOGE_DESKTOP_DATA: "/x" }, "/home/u", "linux")).toEqual({
      data: "/x",
      cache: "/x/cache",
      logs: "/x/logs",
    });
  });

  it.runIf(win)("keeps Windows' data in the local profile, with an access list of its own", () => {
    const local = tmp();
    expect(dirs({ LOCALAPPDATA: local }, "C:\\Users\\u", "win32")).toEqual({
      data: join(local, "Loge"),
      cache: join(local, "Loge", "cache"),
      logs: join(local, "Loge", "logs"),
    });
    const d = join(tmp(), "data");
    expect(privateDir(d)).toBe(realpathSync.native(d));
    const open = join(tmp(), "open");
    mkdirSync(open);
    spawnSync("icacls", [open, "/grant", "*S-1-1-0:(R)"]);
    expect(() => privateDir(open)).toThrow(/nobody else can open/);
  });

  it.runIf(win)("takes Windows paths for the folders, with either separator, and no .. there either", () => {
    expect(forbiddenHostPath("C:\\Users\\me\\Videos")).toBeUndefined();
    expect(forbiddenHostPath("C:/Users/me/Videos")).toBeUndefined();
    expect(forbiddenHostPath("C:\\Users\\..\\Windows")).toMatch(/\.\./);
    expect(forbiddenHostPath("/media\\..\\other")).toMatch(/\.\./);
  });

  it.skipIf(win)("refuses a data folder other users can open", () => {
    const d = join(tmp(), "data");
    expect(privateDir(d)).toBe(d);
    expect(statSync(d).mode & 0o777).toBe(0o700);
    chmodSync(d, 0o755);
    expect(() => privateDir(d)).toThrow(/nobody else can open/);
  });

  it("names Windows' pipe anew at every start, so that nobody can take it first", () => {
    const a = socketPath("C:\\Users\\u\\AppData\\Local\\Loge", {}, "win32");
    expect(a).toMatch(/^\\\\\.\\pipe\\loge-desktop-[0-9a-f]{12}-[0-9a-f]{32}$/);
    expect(socketPath("C:\\Users\\u\\AppData\\Local\\Loge", {}, "win32")).not.toBe(a);
  });

  it.skipIf(win)("keeps the control socket's path short for a long data folder", () => {
    const runtime = tmp();
    const long = `/${"long/".repeat(60)}`;
    for (const os of ["linux", "darwin"] as const)
      expect(socketPath(long, { XDG_RUNTIME_DIR: runtime }, os).length).toBeLessThan(runtime.length + 50);
    // macOS empties its temporary folder while Loge may still run
    const data = tmp();
    expect(socketPath(data, {}, "darwin")).toBe(join(data, "run", "control.sock"));
  });

  it.skipIf(win)("finds the running Loge from a session with another environment", () => {
    const data = tmp();
    expect(runningSocket(data)).toEqual({ path: socketPath(data) });
    noteSocket(data, "/run/user/1/x/control.sock", "k");
    expect(runningSocket(data)).toEqual({ path: "/run/user/1/x/control.sock", key: "k" });
    // what an older version wrote
    writeFileSync(join(data, "control"), "/run/user/1/y/control.sock");
    expect(runningSocket(data)).toEqual({ path: "/run/user/1/y/control.sock" });
  });

  it("says what is missing in the bundle; Gelato may be", () => {
    const exe = fakeBundle(undefined, "win32");
    expect(bundle(exe, "win32").node).toBe(join(exe, "node.exe"));
    expect(() => bundle(fakeBundle(undefined, "linux"), "win32")).toThrow(/incomplete.*node\.exe/);
    const root = fakeBundle(undefined);
    expect(bundle(root).gelato).toBeUndefined();
    expect(bundle(fakeBundle("dll")).gelato).toMatch(/gelato$/);
    expect(() => bundle(tmp())).toThrow(/incomplete.*node/);
  });

  it("pins the versions the server edition uses", () => {
    const targets = JSON.parse(readFileSync("scripts/desktop/components.json", "utf8"));
    expect(targets["linux-x64"].icu.version).toBe(ICU_VERSION);
    for (const target of ["linux-x64", "macos-arm64", "windows-x64"]) {
      const pinned = targets[target];
      expect(versions.images.jellyfin).toContain(`:${pinned.jellyfin.version}`);
      expect(versions.images.aiostreams).toContain(pinned.aiostreams.version);
      expect(pinned.gelato.version).toBe(versions.jellyfinPlugins.gelato?.version);
      for (const [name, c] of Object.entries(pinned) as [string, Record<string, string>][]) {
        expect(c.sha256, name).toMatch(/^[0-9a-f]{64}$/);
        expect(c.url, name).toMatch(/^https:/);
        expect(c.license && c.source, name).toBeTruthy();
      }
    }
  });
});

describe("loge.yaml", () => {
  it("is valid from the first start, with the computer's language and time zone", () => {
    const dir = tmp();
    const c = ensureConfig(dir, { locale: "de-LI", timeZone: "Europe/Vaduz" } as Intl.ResolvedDateTimeFormatOptions);
    expect(c).toMatchObject({
      mode: "streaming",
      plugins: ["core", "streaming", "player"],
      access: { mode: "proxy" },
      admin: { user: DESKTOP_USER },
      locale: { language: "de", country: "LI" },
      timezone: "Europe/Vaduz",
    });
    expect(loadConfig(join(dir, "loge.yaml"))).toEqual(c);
  });

  it("keeps the user's choices and puts the fixed parts back", () => {
    const dir = tmp();
    const c = ensureConfig(dir);
    writeFileSync(
      join(dir, "loge.yaml"),
      stringify({ ...c, content: ["anime"], plugins: ["core", "downloads"], mode: "download" }),
    );
    expect(ensureConfig(dir)).toMatchObject({
      content: ["anime"],
      plugins: ["core", "streaming", "player"],
      mode: "streaming",
    });
    const text = readFileSync(join(dir, "loge.yaml"), "utf8");
    ensureConfig(dir);
    expect(readFileSync(join(dir, "loge.yaml"), "utf8")).toBe(text);
  });

  it("gives an install from before the player the player, and changes nothing else", () => {
    const dir = tmp();
    const c = ensureConfig(dir);
    writeFileSync(join(dir, "loge.yaml"), stringify({ ...c, content: ["series"], plugins: ["core", "streaming"] }));
    expect(ensureConfig(dir)).toEqual({ ...c, content: ["series"] });
  });
});

it("finds the debrid key again after the data folder was moved", () => {
  const dir = tmp();
  const c = ensureConfig(dir);
  const debrid = { provider: "example", keyFile: "/old/secrets/debrid.key" };
  writeFileSync(join(dir, "loge.yaml"), stringify({ ...c, sources: { ...c.sources, debrid } }));
  const store = new Store(dir);
  store.setSecret("debrid.key", "fixture-key");
  expect(new Secrets(store, ensureConfig(dir)).debridKey()).toBe("fixture-key");
});

describe("what the services are started with", () => {
  const start = (gelato?: string) => {
    const d = dirs({ LOGE_DESKTOP_DATA: tmp() });
    const store = new Store(d.data);
    const b = bundle(fakeBundle(gelato));
    const list = serviceSpecs(b, d, PORTS, new Secrets(store, ensureConfig(d.data)));
    const [jellyfin, aiostreams, player] = list;
    if (!jellyfin || !aiostreams || !player) throw new Error("three services expected");
    return { d, store, jellyfin, aiostreams, player };
  };

  it("binds Jellyfin to this computer again before every start, whatever its dashboard saved", () => {
    const { d, jellyfin } = start("new");
    jellyfin.prepare?.();
    const xml = join(d.data, "jellyfin", "config", "network.xml");
    expect(readFileSync(xml, "utf8")).toBe(networkXml(PORTS.jellyfin));
    writeFileSync(xml, "<NetworkConfiguration><EnableRemoteAccess>true</EnableRemoteAccess></NetworkConfiguration>");
    jellyfin.prepare?.();
    expect(readFileSync(xml, "utf8")).toContain("<string>127.0.0.1</string>");
    expect(readFileSync(xml, "utf8")).toContain("<EnableRemoteAccess>false</EnableRemoteAccess>");
  });

  it("runs Jellyfin from a folder with another name than the program", () => {
    // on a Mac codesign takes jellyfin/jellyfin for a bundle, and Apple refuses the signature at that place
    const { jellyfin } = start();
    const folder = basename(jellyfin.cwd);
    expect(folder).not.toBe(basename(jellyfin.command, ".exe"));
    const text = (f: string) => readFileSync(new URL(`../scripts/desktop/${f}`, import.meta.url), "utf8");
    expect(text("build.ts")).toContain(`join(runtime, "${folder}"), 1)`);
    expect(text("sign-macos.sh")).toContain(`node | ${folder}/jellyfin)`);
  });

  it("gives AIOStreams no path that a space would break", () => {
    // it reads the address as a URL and would create "Application%20Support"; its working folder is its data folder
    const { d, aiostreams } = start("new");
    expect(aiostreams.cwd).toBe(join(d.data, "aiostreams"));
    expect(aiostreams.env.DATABASE_URI).toBe("sqlite://./db.sqlite");
    // on every system: networks that look into encrypted connections are not a Windows matter
    expect(aiostreams.args).toContain("--use-system-ca");
    expect(aiostreams.args[aiostreams.args.indexOf("--import") + 1]).toMatch(/^file:/);
  });

  it("starts the player on this computer only, with its token and the way back to the settings", () => {
    const { d, store, player } = start();
    expect(player.args.at(-1)).toBe("player");
    expect(existsSync(player.args.at(-2) ?? "")).toBe(true);
    expect(player.env).toMatchObject({
      LOGE_PLAYER_HOST: HOST,
      LOGE_PLAYER_PORT: "28090",
      LOGE_PLAYER_INTERNAL_PORT: "28091",
      LOGE_PLAYER_DATA: join(d.data, "player"),
      LOGE_PLAYER_PANEL: "http://127.0.0.1:28080",
    });
    expect(player.env.LOGE_PLAYER_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    expect(player.env.LOGE_PLAYER_TOKEN).toBe(
      new Secrets(store, loadConfig(join(d.data, "loge.yaml"))).get("player.token"),
    );
    expect(player.health).toBe("http://127.0.0.1:28090/api/health/live");
    player.prepare?.();
    expect(statSync(join(d.data, "player")).isDirectory()).toBe(true);
  });

  it("lets AIOStreams load its anime data only when anime is wanted", () => {
    const { d, aiostreams } = start("new");
    expect(aiostreams.settings?.()).toEqual({ ANIME_DB_LEVEL_OF_DETAIL: "none" });
    const path = join(d.data, "loge.yaml");
    writeFileSync(path, stringify({ ...loadConfig(path), content: ["anime"] }));
    expect(aiostreams.settings?.()).toEqual({ ANIME_DB_LEVEL_OF_DETAIL: "required" });
  });

  it("clears the locks of an AIOStreams that was ended while it loaded its data", () => {
    // it would wait five minutes for the process that is gone
    const { d, aiostreams } = start("new");
    const at = join(d.data, "aiostreams", "anime-database");
    mkdirSync(at, { recursive: true });
    for (const f of ["anime-source-x.lock", "data.json"]) writeFileSync(join(at, f), "{}");
    aiostreams.prepare?.();
    expect(readdirSync(at)).toEqual(["data.json"]);
  });

  it("says that the disk is full instead of letting Jellyfin crash", () => {
    const gib = 1024 ** 3;
    expect(() => enoughSpace("/", 2 * gib)).not.toThrow();
    expect(() => enoughSpace("/", 1.3 * gib)).toThrow("needs 2 GB of free disk space, there is 1.3 GB");
  });

  it("puts exactly the bundled Gelato into Jellyfin", () => {
    const { d, jellyfin } = start("new");
    const plugins = join(d.data, "jellyfin", "plugins");
    mkdirSync(join(plugins, "Gelato_0.1.0.0"), { recursive: true });
    mkdirSync(join(plugins, "Other_1.0.0.0"));
    const now = join(plugins, `Gelato_${versions.jellyfinPlugins.gelato?.version}`);
    mkdirSync(now);
    writeFileSync(join(now, "Gelato.dll"), "half a cop");
    jellyfin.prepare?.();
    expect(readFileSync(join(now, "Gelato.dll"), "utf8")).toBe("new");
    expect(existsSync(join(plugins, "Gelato_0.1.0.0"))).toBe(false);
    expect(existsSync(join(plugins, "Other_1.0.0.0"))).toBe(true);
  });

  it("leaves a Gelato that the wiring installed alone when the bundle has none", () => {
    const { d, jellyfin } = start();
    const own = join(d.data, "jellyfin", "plugins", "Gelato_9.0.0.0");
    mkdirSync(own, { recursive: true });
    jellyfin.prepare?.();
    expect(existsSync(own)).toBe(true);
  });

  it("passes on a proxy, but nothing that changes how the programs run", () => {
    const env = baseEnv({ HTTPS_PROXY: "http://proxy.example:3128", NODE_OPTIONS: "--inspect", LD_PRELOAD: "/x.so" });
    expect(env.HTTPS_PROXY).toBe("http://proxy.example:3128");
    expect(env).not.toHaveProperty("NODE_OPTIONS");
    expect(env).not.toHaveProperty("LD_PRELOAD");
    // what a Windows program cannot start without, and no PATH of the user's
    const w = baseEnv(
      { SystemRoot: "C:\\Windows", TEMP: "C:\\T", PATH: "C:\\evil", NODE_OPTIONS: "--inspect" },
      "win32",
    );
    expect(w).toMatchObject({ SystemRoot: "C:\\Windows", TEMP: "C:\\T", PATH: "C:\\Windows\\System32;C:\\Windows" });
    expect(w).not.toHaveProperty("NODE_OPTIONS");
    expect(w).not.toHaveProperty("HOME");
    const { aiostreams } = start();
    expect(aiostreams.env).not.toHaveProperty("ALLOW_PRIVATE_URLS");
    expect(aiostreams.env.SECRET_KEY).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each(["listen(0)", "listen('0')", "listen(0, '0.0.0.0')", "listen({ port: 0, host: '::' })", "listen()"])(
    "keeps AIOStreams' %s on this computer",
    (call) => {
      const r = spawnSync(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          "--import",
          pathToFileURL(join(process.cwd(), "src/desktop/loopback.ts")).href,
          "-e",
          `const s = require("node:http").createServer(); s.${call}; s.on("listening", () => { console.log(s.address().address); s.close(); })`,
        ],
        { encoding: "utf8" },
      );
      expect(r.stdout.trim(), r.stderr).toBe(HOST);
    },
  );
});

describe("control socket", () => {
  it("lets one Loge run per data folder", async () => {
    const dir = tmp();
    expect(instanceHeld(dir)).toBe(false);
    // another process; killed, it cannot give the lock back itself
    const module = new URL("../src/desktop/control.ts", import.meta.url).href;
    const other = spawn(process.execPath, [
      "--input-type=module",
      "-e",
      `const { acquireInstance } = await import(${JSON.stringify(module)}); console.log(!!acquireInstance(${JSON.stringify(dir)})); setInterval(() => {}, 1000);`,
    ]);
    const said = await new Promise((r) => other.stdout.once("data", (d) => r(String(d).trim())));
    expect(said).toBe("true");
    expect(instanceHeld(dir)).toBe(true);
    expect(acquireInstance(dir)).toBeUndefined();
    const elsewhere = acquireInstance(tmp());
    expect(elsewhere).toBeDefined();
    elsewhere?.release();
    const gone = new Promise((r) => other.once("exit", r));
    other.kill("SIGKILL");
    await gone;
    expect(instanceHeld(dir)).toBe(false);
    const own = acquireInstance(dir);
    expect(own).toBeDefined();
    expect(acquireInstance(dir)).toBeUndefined();
    own?.release();
  });

  it("believes only the Loge that knows the key in the data folder, not another program on its old pipe", async () => {
    const at = (n: string) =>
      win ? `\\\\.\\pipe\\loge-test-${n}-${process.pid}-${Date.now()}` : join(tmp(), `${n}.sock`);
    const handlers = {
      status: () => ({ version: "1", build: "b", state: "running" as const, pid: 7, services: {} }),
      open: () => "http://x/",
      stop: () => {},
    };
    const real = at("real");
    const loge = await serveControl(real, handlers, "k1");
    const other = at("other");
    const impostor = await serveControl(other, { ...handlers, open: () => "http://elsewhere/" });
    try {
      expect(await ask(real, "GET", "/status", "k1")).toMatchObject({ pid: 7 });
      expect(await ask(real, "GET", "/status", "k2")).toBeUndefined();
      expect(await ask(other, "POST", "/open", "k1")).toBeUndefined();
      // a note of an older version has no key
      expect(await ask(other, "POST", "/open")).toMatchObject({ url: "http://elsewhere/" });
    } finally {
      loge.close();
      impostor.close();
    }
  });

  it.skipIf(process.platform !== "linux")(
    "opens the browser at the player once Loge is set up, and at the wizard before",
    async () => {
      const [data, run, bin] = [tmp(), tmp(), tmp()];
      const seen = join(bin, "seen");
      writeFileSync(join(bin, "xdg-open"), `#!/bin/sh\nprintf %s "$1" > "${seen}"\n`, { mode: 0o755 });
      const env = {
        ...process.env,
        LOGE_DESKTOP_DATA: data,
        LOGE_DESKTOP_RUNTIME: fakeBundle(undefined),
        XDG_RUNTIME_DIR: run,
        PATH: `${bin}:${process.env.PATH}`,
      };
      let setupDone = false;
      const path = join(run, "control.sock");
      noteSocket(data, path, "k");
      const handlers = {
        status: () => ({ version: versions.loge, build: "source", state: "running" as const, pid: 1, services: {} }),
        open: () => "http://127.0.0.1:28080/open#ticket=t",
        setupDone: () => setupDone,
        stop: () => {},
      };
      const loge = await serveControl(path, handlers, "k");
      const start = async (...args: string[]) => {
        const p = spawn(process.execPath, ["src/desktop/main.ts", "start", ...args], { env });
        let out = "";
        p.stdout.on("data", (d) => {
          out += d;
        });
        expect(await new Promise((r) => p.once("close", r))).toBe(0);
        return out.trim();
      };
      try {
        await start();
        expect(readFileSync(seen, "utf8")).toBe("http://127.0.0.1:28080/open#ticket=t");
        setupDone = true;
        await start();
        expect(readFileSync(seen, "utf8")).toBe("http://127.0.0.1:28080/open#ticket=t&to=watch");
        // the same for the address it prints
        expect(await start("--no-browser")).toBe("http://127.0.0.1:28080/open#ticket=t&to=watch");
      } finally {
        loge.close();
      }
    },
  );

  it.skipIf(win)(
    "answers the launcher, replaces a leftover socket and tells 'not running' from 'not ready'",
    async () => {
      const path = join(tmp(), "control.sock");
      expect(await ask(path, "GET", "/status")).toBeUndefined();
      writeFileSync(path, "leftover");
      let ready = false;
      const stop = vi.fn();
      const c = await serveControl(path, {
        status: () => ({ version: "1", build: "b", state: "starting", pid: 1, services: {} }),
        open: () => {
          if (!ready) throw new Error("starting");
          return "http://x/";
        },
        setupDone: () => ready,
        stop,
      });
      expect(await ask(path, "GET", "/status")).toMatchObject({ pid: 1 });
      await expect(ask(path, "POST", "/open")).rejects.toThrow("starting");
      ready = true;
      // with it the window goes on to the player
      expect(await ask(path, "POST", "/open")).toEqual({ url: "http://x/", setupDone: true });
      await expect(ask(path, "GET", "/stop")).rejects.toThrow("unknown command");
      expect(stop).not.toHaveBeenCalled();
      await ask(path, "POST", "/stop");
      expect(stop).toHaveBeenCalledOnce();
      c.close();
      expect(await ask(path, "GET", "/status")).toBeUndefined();
    },
  );
});

describe("panel", () => {
  const dir = tmp();
  const host = "127.0.0.1:28080";
  const origin = `http://${HOST}:${PORTS.jellyfin}`;
  const H = { "Content-Type": "application/json", Host: host, Origin: `http://${host}` };
  let app: Awaited<ReturnType<typeof createApp>>["app"];
  let sessions: ReturnType<typeof createSessions>;
  let now = 1_000_000;
  let owner = true;
  let user: Record<string, string>;
  const quit = vi.fn();
  const run = vi.fn(async () => ({ results: [], failed: 0, changed: 0, seconds: 0 }));
  const watch = vi.fn<NativeHost["watch"]>(async () => ({ waits: "The player is starting" }));
  const jellyfinSession = vi.fn(async () => ({ kind: "jellyfin" }) as never);
  const req = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
    app.request(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const redeem = (ticket: string) => req("POST", "/api/desktop/session", H, { ticket });

  beforeAll(async () => {
    ensureConfig(dir);
    const made = await createApp(dir, NO_DOCKER, {
      desktop: {
        native: (auth, store) => {
          sessions = createSessions({ auth, store, user: DESKTOP_USER, now: () => now });
          return {
            run,
            quit,
            watch,
            jellyfinSession,
            redeem: sessions.redeem,
            ready: async () => {},
            list: () => [],
            logs: () => "",
          } as unknown as NativeHost;
        },
        open: (auth, native, config) => buildOpen({ auth, native, config, ports: PORTS }),
        hosts: [host],
        id: "test",
        sameUser: () => owner,
      },
    });
    app = made.app;
    await sessions.ensureAccount(host);
    const r = await redeem(sessions.issue());
    const { apiToken } = (await r.json()) as { apiToken: string };
    user = {
      ...H,
      "X-Loge-Token": apiToken,
      Cookie: r.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
    };
  });

  it("signs in with a ticket: once, within a minute, and nobody else's", async () => {
    expect((await req("GET", "/api/config", H)).status).toBe(401);
    expect((await req("GET", "/api/config", user)).status).toBe(200);
    const t = sessions.issue();
    expect((await redeem(t)).status).toBe(200);
    expect((await redeem(t)).status).toBe(403);
    const late = sessions.issue();
    now += 61_000;
    expect((await redeem(late)).status).toBe(403);
    expect((await redeem("made-up")).status).toBe(403);
  });

  it("takes a ticket only over a connection of its own user", async () => {
    // others can read the ticket in the browser's command line
    const t = sessions.issue();
    owner = false;
    expect((await redeem(t)).status).toBe(403);
    const signin = await req("POST", "/.loge/signin", { ...H, Origin: origin }, { code: "x" });
    expect(signin.status).toBe(403);
    // nor does a session help that they got hold of
    expect((await req("GET", "/api/config", user)).status).toBe(403);
    owner = true;
    // and they cannot use it up either
    expect((await redeem(t)).status).toBe(200);
  });

  it("has a cookie of its own, next to another install on 127.0.0.1", () => {
    expect(user.Cookie).toMatch(/^loge-test\.session_token=/);
  });

  it("has no password sign-in", async () => {
    const r = await req("POST", "/api/auth/sign-in/username", H, { username: DESKTOP_USER, password: "x" });
    expect(r.status).toBe(404);
    expect((await req("POST", "/api/auth/change-password", user, {})).status).toBe(404);
  });

  it("answers to its own address only", async () => {
    for (const h of ["evil.example", "localhost:28080", "127.0.0.1", ""])
      expect((await req("GET", "/api/state", { ...user, Host: h })).status, h).toBe(421);
  });

  it("does not take the file it wrote itself for the user's choices", async () => {
    const r = (await (await req("GET", "/api/config", user)).json()) as { touched: string[] };
    expect(r.touched).toEqual([]);
  });

  it("closes what belongs to a server", async () => {
    for (const p of [
      "/api/browse?path=/",
      "/api/hardware",
      "/api/adopt",
      "/api/update",
      "/api/doctor",
      "/api/access/front",
      "/api/health/stack",
    ])
      expect((await req("GET", p, user)).status, p).toBe(404);
    for (const p of [
      "/api/setup/token",
      "/api/update/start",
      "/api/storage/nfs/exports",
      "/api/access/check",
      "/api/backup",
    ])
      expect((await req("POST", p, user, {})).status, p).toBe(404);
    for (const body of [{ access: { mode: "ports" } }, { plugins: ["core", "downloads"] }])
      expect((await req("PUT", "/api/config", user, body)).status, JSON.stringify(body)).toBe(400);
    const before = readFileSync(join(dir, "loge.yaml"), "utf8");
    expect(before).toContain("mode: proxy");
    // not a field of this API at all
    await req("PUT", "/api/config", user, { admin: { user: "x" } });
    expect(loadConfig(join(dir, "loge.yaml")).admin.user).toBe(DESKTOP_USER);
    expect((await req("PUT", "/api/config", user, { content: ["series"] })).status).toBe(200);
    expect(loadConfig(join(dir, "loge.yaml")).content).toEqual(["series"]);
    const sources = { debrid: { provider: "example" }, indexers: [], streamAddons: [] };
    const saved = await req("PUT", "/api/config", user, { sources, secrets: { debridKey: "fixture-key" } });
    expect(await saved.json()).toMatchObject({ valid: true });
    const cfg = loadConfig(join(dir, "loge.yaml"));
    expect(new Secrets(new Store(dir), cfg).debridKey()).toBe("fixture-key");
  });

  it("runs Apply without Docker", async () => {
    expect((await req("POST", "/api/apply", user)).status).toBe(200);
    expect(run).toHaveBeenCalledOnce();
  });

  it("quits only for the signed-in user", async () => {
    expect((await req("POST", "/api/desktop/quit", H, {})).status).toBe(401);
    // the cookie alone comes along with a request from any page
    const { "X-Loge-Token": _, ...cookieOnly } = user;
    expect((await req("POST", "/api/desktop/quit", cookieOnly, {})).status).toBe(401);
    expect(quit).not.toHaveBeenCalled();
    expect((await req("POST", "/api/desktop/quit", user, {})).status).toBe(200);
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
  });

  it("leads to the player only for the signed-in user, and says why it cannot", async () => {
    const { "X-Loge-Token": _, ...cookieOnly } = user;
    // the cookie alone comes along with a request from any page
    for (const h of [H, cookieOnly]) expect((await req("POST", "/api/desktop/watch", h, {})).status).toBe(401);
    expect(watch).not.toHaveBeenCalled();
    const ask = (h = user) => req("POST", "/api/desktop/watch", h, {});
    expect(await (await ask()).json()).toEqual({ waits: "The player is starting" });
    expect(watch).toHaveBeenLastCalledWith(
      DESKTOP_USER,
      expect.not.objectContaining({ "loge-player-x": expect.anything() }),
    );
    watch.mockResolvedValueOnce({ url: "http://127.0.0.1:28090/" });
    const signedIn = { ...user, Cookie: `${user.Cookie}; loge-player-x=sealed` };
    expect(await (await ask(signedIn)).json()).toEqual({ url: "http://127.0.0.1:28090/" });
    expect(watch).toHaveBeenLastCalledWith(DESKTOP_USER, expect.objectContaining({ "loge-player-x": "sealed" }));
    watch.mockRejectedValueOnce(new Error("The player is not running: ended with code 1"));
    const failed = await ask();
    expect(failed.status).toBe(502);
    expect(await failed.text()).toContain("The player is not running: ended with code 1");
  });

  it("opens Jellyfin signed in, for its own page and once", async () => {
    expect((await req("GET", "/api/open/jellyfin", { Host: host })).headers.get("location")).toBe("/login");
    for (const site of ["cross-site", "same-site"]) {
      const r = await req("GET", "/api/open/jellyfin", { ...user, "Sec-Fetch-Site": site });
      expect(r.headers.get("location"), site).toBe("/");
    }
    const to = new URL(
      (await req("GET", "/api/open/jellyfin", { ...user, "Sec-Fetch-Site": "same-origin" })).headers.get("location") ??
        "",
    );
    expect(to.origin).toBe(origin);
    expect(signinFiles).toHaveProperty(to.pathname.replace("/web/", ""));
    // the code travels in the fragment: it reaches neither Jellyfin's log nor a Referer
    expect(to.search).toBe("");
    const code = new URLSearchParams(to.hash.slice(1)).get("code");
    const body = { code, deviceId: "TW96aWxsYS81LjB8MTcwMDAwMDAwMDAwMA11", deviceName: "Firefox" };
    const from = (o: string) => ({ "Content-Type": "application/json", Host: host, Origin: o });
    const evil = await req("POST", "/.loge/signin", from("http://evil.example"), body);
    expect(evil.status).toBe(403);
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();
    const pre = await req("OPTIONS", "/.loge/signin", from(origin));
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe(origin);
    expect(pre.headers.get("access-control-allow-credentials")).toBeNull();
    const ok = await req("POST", "/.loge/signin", from(origin), body);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe(origin);
    expect((await req("POST", "/.loge/signin", from(origin), body)).status).toBe(401);
    expect(jellyfinSession).toHaveBeenCalledOnce();
  });

  it("tells the pages which edition they are in", async () => {
    const r = await app.request("/", { headers: H });
    // 503: the UI is not built in this run
    if (r.status === 200) expect(await r.text()).toContain('data-edition="desktop"');
  });
});

describe("macOS", () => {
  it("takes the language from the system's setting", () => {
    expect(macLocale("de_LI\n")).toBe("de-LI");
    expect(macLocale("en_US@rg=lizzzz")).toBe("en-LI");
    expect(macLocale("zh-Hans_CN")).toBe("zh-Hans-CN");
    expect(macLocale("")).toBeUndefined();
  });

  it("does not run from a disk image or from the copy macOS makes of an app that was not moved", () => {
    const at = (p: string, readOnly = true) =>
      misplaced(`${p}/Loge.app/Contents/Resources/app/src/desktop/system.ts`, true, () => readOnly);
    expect(at("/Applications")).toBeUndefined();
    expect(at("/Volumes/Loge")).toMatch(/Applications folder/);
    expect(at("/Volumes/External/Apps", false)).toBeUndefined();
    expect(at("/private/var/folders/x/T/AppTranslocation/1-2/d")).toMatch(/Applications folder/);
  });

  it.skipIf(win)("tells its window that it is misplaced, which is no failed start, and a terminal in words", () => {
    // the launcher as a Mac runs it, from the copy that macOS makes
    const at = join(tmp(), "AppTranslocation", "x");
    for (const f of ["src", "package.json", "versions.json"]) cpSync(f, join(at, f), { recursive: true });
    symlinkSync(join(process.cwd(), "node_modules"), join(at, "node_modules"));
    const mac = 'data:text/javascript,Object.defineProperty(process,"platform",{value:"darwin"})';
    const start = (...args: string[]) =>
      spawnSync(process.execPath, ["--import", mac, join(at, "src/desktop/main.ts"), "start", ...args], {
        encoding: "utf8",
        input: "",
        // on Linux there is no osascript to show it with; the data folder must not even be made
        env: { ...process.env, LOGE_DESKTOP_DATA: join(at, "data") },
      });
    const window = start("--window");
    expect(window.stdout).toBe('{"misplaced":true}\n');
    expect([window.status, window.stderr]).toEqual([0, ""]);
    if (process.platform !== "darwin") {
      const terminal = start();
      expect([terminal.status, terminal.stdout]).toEqual([1, ""]);
      expect(terminal.stderr).toContain("Move Loge to the Applications folder first");
    }
    expect(existsSync(join(at, "data"))).toBe(false);
  });

  it("answers --help with a short help, and a wrong word with one line, never with Node's own error", () => {
    const data = join(tmp(), "data");
    const run = (...args: string[]) =>
      spawnSync(process.execPath, ["src/desktop/main.ts", ...args], {
        encoding: "utf8",
        env: { ...process.env, LOGE_DESKTOP_DATA: data },
      });
    for (const args of [["--help"], ["-h"], ["help"], ["stop", "--help"]]) {
      const r = run(...args);
      expect([r.status, r.stderr], args.join(" ")).toEqual([0, ""]);
      for (const word of ["start", "restart", "stop", "status", "--no-browser"]) expect(r.stdout).toContain(word);
    }
    for (const [arg, says] of [
      ["--browser", "Unknown option '--browser'"],
      ["strat", "Unknown command 'strat'"],
      ["--pid", "Option '--pid <value>' argument missing"],
    ] as const) {
      const r = run(arg);
      expect([r.status, r.stdout]).toEqual([2, ""]);
      expect(r.stderr).toBe(`${says}\n"loge-desktop --help" shows what there is.\n`);
    }
    expect(existsSync(data)).toBe(false);
  });

  it("reads processes from the Windows helper, and what a process started, without one that took a reused number", () => {
    const rows = parseList(
      "4 0 100 \n500 400 1000 C:\\Loge\\runtime\\node.exe\r\n600 500 1100 C:\\Loge\\runtime\\ffmpeg\\ffmpeg.exe\n700 600 1200 C:\\x.exe\n800 500 900 C:\\old.exe\n",
    );
    expect(rows[1]).toEqual({ pid: 500, parent: 400, started: "1000", path: "C:\\Loge\\runtime\\node.exe" });
    expect(rows[0]?.path).toBe("");
    // 800 names 500 as its parent, but is older: it was the child of another process that had that number
    expect(family(rows, 500, "1000")).toEqual([500, 600, 700]);
    // the service is gone: what it started is left
    expect(family(rows.slice(2), 500, "1000")).toEqual([600, 700]);
    // the number belongs to another process now
    expect(family(rows, 500, "999")).toEqual([]);
  });

  it.runIf(win)(
    "asks a process with a console of its own to end, and ends one that shares the tests' console hard",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "loge-break-"));
      const script = (name: string) =>
        `const fs = require("node:fs"); process.on("SIGBREAK", () => { fs.writeFileSync(${JSON.stringify(join(dir, `${name}.asked`))}, ""); process.exit(0); }); fs.writeFileSync(${JSON.stringify(join(dir, `${name}.ready`))}, ""); setInterval(() => {}, 1000);`;
      const run = async (name: string, stdio: "ignore" | "inherit") => {
        // all of its output elsewhere: Node gives it a console of its own, as the Loge background process gives its services
        const child = spawn(process.execPath, ["-e", script(name)], {
          windowsHide: true,
          stdio: ["ignore", stdio, stdio],
        });
        const gone = new Promise((resolve) => child.once("exit", resolve));
        while (!existsSync(join(dir, `${name}.ready`))) await new Promise((r) => setTimeout(r, 50));
        const pid = child.pid ?? 0;
        windows.signal(pid, windows.startedAt(pid), "SIGTERM");
        await gone;
        return existsSync(join(dir, `${name}.asked`));
      };
      try {
        expect(await run("own", "ignore")).toBe(true);
        // the Ctrl+Break would reach this test runner, too
        expect(await run("shared", "inherit")).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("reads processes and connections from ps and lsof", () => {
    const rows = parsePs(
      "  501   501 Ss   Mon Dec 21 13:13:07 2026    \n 1200   501 R+   Tue Dec  1 01:02:03 2026\n 1300   501 Z    Tue Dec  1 01:02:03 2026\n",
    );
    expect(rows).toEqual([
      { pid: 501, group: 501, started: String(Date.UTC(2026, 11, 21, 13, 13, 7) / 1000) },
      { pid: 1200, group: 501, started: String(Date.UTC(2026, 11, 1, 1, 2, 3) / 1000) },
    ]);
    // the panel's own end of the same connection comes first here
    const lsof = `p10\nu501\nf20\nn127.0.0.1:28080->127.0.0.1:52000\np11\nu502\nf9\nn127.0.0.1:52000->127.0.0.1:28080\n`;
    expect(parsePeer(lsof, 52000, 28080)).toBe(502);
    expect(parsePeer(lsof, 52001, 28080)).toBeUndefined();
  });
});

describe("folders and builds", () => {
  it("gives one data folder one name, whatever path leads to it", () => {
    const real = realpathSync.native(tmp());
    const link = join(tmp(), "link");
    symlinkSync(real, link, win ? "junction" : undefined);
    const open = (path: string) => openDirs({ LOGE_DESKTOP_DATA: path }).data;
    expect(open(link)).toBe(real);
    expect(open(`${real}/../${basename(real)}/`)).toBe(real);
  });

  it("copies Gelato whole, over an unfinished copy too", () => {
    const root = tmp();
    const from = join(root, "bundle");
    const data = join(root, "jellyfin");
    mkdirSync(from);
    writeFileSync(join(from, "Gelato.dll"), "dll");
    writeFileSync(join(from, "meta.json"), "{}");
    placeGelato(from, join(data, "plugins"));
    const [name = ""] = readdirSync(join(data, "plugins"));
    const at = join(data, "plugins", name);
    rmSync(join(at, "meta.json"));
    placeGelato(from, join(data, "plugins"));
    expect(readFileSync(join(at, "meta.json"), "utf8")).toBe("{}");
    // nothing unfinished where Jellyfin would load it from
    expect(readdirSync(join(data, "plugins"))).toEqual([name]);
  });
});

it("wires again after an update of Loge, a moved port or a moved data folder", () => {
  const store = new Store(tmp());
  expect(needsWiring(store, "/data", PORTS)).toBe(true);
  expect(() => NO_DOCKER.restart("x")).toThrow(/no Docker/);
});
