// The services of Loge Desktop as processes: what the plugins describe as containers (src/plugins/core.ts, streaming.ts
// and player.ts), started from the bundle and bound to this computer.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { versions } from "../catalog.ts";
import { loadConfig } from "../config.ts";
import type { Secrets } from "../ctx.ts";
import { writeDurable } from "../fsutil.ts";
import { lockIn, restore } from "../jellyfin-lock.ts";
import { hex } from "../secrets.ts";
import { keepName } from "../wire/jellyfin-users.ts";
import { TOKEN as PLAYER_TOKEN } from "../wire/player.ts";
import { type Bundle, type Dirs, serviceDir } from "./paths.ts";
import { HOST, type Ports } from "./ports.ts";
import type { ServiceSpec } from "./supervisor.ts";

/** The version of Microsoft's ICU libraries in the Linux bundle (scripts/desktop/components.json); .NET loads exactly it. */
export const ICU_VERSION = "72.1.0.3";

/** What a service may see of the user's environment: a proxy and certificates of the network, never NODE_OPTIONS & co. */
const PASS = [
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];

/** What a Windows program cannot do without: its system folder, the user's folders, where temporary files go. */
const PASS_WINDOWS = [
  "SystemRoot",
  "SystemDrive",
  "windir",
  "ComSpec",
  "PATHEXT",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "ProgramFiles",
  "TEMP",
  "TMP",
  "USERNAME",
  "USERDOMAIN",
  "COMPUTERNAME",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
];

export function baseEnv(env: NodeJS.ProcessEnv = process.env, platform = process.platform): Record<string, string> {
  const keep = (keys: string[]) => Object.fromEntries(keys.flatMap((k) => (env[k] ? [[k, env[k]]] : [])));
  if (platform === "win32") {
    const root = env.SystemRoot ?? "C:\\Windows";
    return { ...keep([...PASS, ...PASS_WINDOWS]), PATH: `${root}\\System32;${root}` };
  }
  return { HOME: homedir(), PATH: "/usr/bin:/bin", ...keep(PASS) };
}

/**
 * Jellyfin's network settings, written before every start so that a change in its dashboard cannot open it to the
 * network: this address only, no discovery answers, no remote access. What the file leaves out is Jellyfin's default.
 */
export function networkXml(port: number): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<NetworkConfiguration xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <EnableHttps>false</EnableHttps>
  <RequireHttps>false</RequireHttps>
  <InternalHttpPort>${port}</InternalHttpPort>
  <PublicHttpPort>${port}</PublicHttpPort>
  <AutoDiscovery>false</AutoDiscovery>
  <EnableUPnP>false</EnableUPnP>
  <EnableIPv4>true</EnableIPv4>
  <EnableIPv6>false</EnableIPv6>
  <EnableRemoteAccess>false</EnableRemoteAccess>
  <LocalNetworkAddresses>
    <string>${HOST}</string>
  </LocalNetworkAddresses>
</NetworkConfiguration>
`;
}

const JELLYFIN_FREE = 2 * 1024 ** 3;
const freeSpace = (path: string) => {
  const s = statfsSync(path);
  return s.bavail * s.bsize;
};
/** Jellyfin ends at once with less free space than this. The person should read why, not that it crashed five times. */
export function enoughSpace(path: string, free = freeSpace(path)): void {
  if (free < JELLYFIN_FREE)
    throw new Error(
      `Jellyfin needs 2 GB of free disk space, there is ${(free / 1024 ** 3).toFixed(1)} GB. Make room, then run Apply again`,
    );
}

/**
 * Before a start of Jellyfin, when none runs: a lock in its database is then one that a power cut or a kill left there
 * (src/jellyfin-lock.ts). One that cannot be repaired keeps Jellyfin from starting, with the reason: it would wait for good.
 */
export function repairDatabase(file: string): void {
  let lock: string | undefined;
  try {
    lock = lockIn(file);
  } catch {} // a database that cannot be read is Jellyfin's to complain about
  if (lock === undefined) return;
  const name = keepName();
  const cut = "was cut off while it changed its database";
  try {
    restore(file, name);
  } catch (e) {
    throw new Error(`Jellyfin ${cut}. Loge could not repair it: ${(e as Error).message}. The database: ${file}`);
  }
  console.log(`jellyfin: ${cut}; put back its own copy from before. As it was: ${join(dirname(file), name)}`);
}

/** Gelato from the bundle in Jellyfin's plugin folder, in exactly this release's version. */
export function placeGelato(from: string, plugins: string): void {
  const p = versions.jellyfinPlugins.gelato;
  if (!p) throw new Error("versions.json has no Gelato");
  const name = `${p.name}_${p.version}`;
  const to = join(plugins, name);
  mkdirSync(plugins, { recursive: true });
  // Jellyfin loads neither of two copies of a plugin
  for (const d of readdirSync(plugins))
    if (d.startsWith(`${p.name}_`) && d !== name) rmSync(join(plugins, d), { recursive: true });
  // Jellyfin writes the plugin's state into meta.json
  const same = (f: string) =>
    existsSync(join(to, f)) && (f === "meta.json" || readFileSync(join(to, f)).equals(readFileSync(join(from, f))));
  if (readdirSync(from).every(same)) return;
  // whole or not at all; a half copy next to the plugins would be loaded as one
  const part = join(plugins, "..", "gelato.part");
  rmSync(part, { recursive: true, force: true });
  cpSync(from, part, { recursive: true });
  rmSync(to, { recursive: true, force: true });
  renameSync(part, to);
}

/**
 * AIOStreams answers only when it has loaded its anime data sets: 100 MB at the first start, minutes on a slow line, and
 * for nothing when no anime is watched.
 */
export const wantsAnime = (dataDir: string) => loadConfig(join(dataDir, "loge.yaml")).content.includes("anime");

export function serviceSpecs(b: Bundle, d: Dirs, ports: Ports, secrets: Secrets): ServiceSpec[] {
  const jf = serviceDir(d, "jellyfin");
  const aio = serviceDir(d, "aiostreams");
  const player = serviceDir(d, "player");
  const url = (p: number) => `http://${HOST}:${p}`;
  return [
    {
      id: "jellyfin",
      command: join(b.jellyfin, process.platform === "win32" ? "jellyfin.exe" : "jellyfin"),
      args: [
        ...["--datadir", jf],
        ...["--configdir", join(jf, "config")],
        ...["--cachedir", join(d.cache, "jellyfin")],
        ...["--logdir", join(d.logs, "jellyfin")],
        ...["--webdir", join(b.jellyfin, "jellyfin-web")],
        ...["--ffmpeg", b.ffmpeg],
      ],
      cwd: b.jellyfin,
      env: {
        ...baseEnv(),
        // macOS brings its own
        ...(process.platform === "linux" ? { DOTNET_SYSTEM_GLOBALIZATION_APPLOCALICU: ICU_VERSION } : {}),
        DOTNET_CLI_TELEMETRY_OPTOUT: "1",
      },
      health: `${url(ports.jellyfin)}/health`,
      healthy: "Healthy",
      // before that "Degraded", also while it converts its database, then for a moment that it is loading, in its language
      broken: "Unhealthy",
      stopWhenUp: true,
      prepare: () => {
        for (const p of [join(jf, "config"), join(d.cache, "jellyfin"), join(d.logs, "jellyfin")])
          mkdirSync(p, { recursive: true, mode: 0o700 });
        enoughSpace(jf);
        writeDurable(join(jf, "config", "network.xml"), networkXml(ports.jellyfin), 0o600);
        if (b.gelato) placeGelato(b.gelato, join(jf, "plugins"));
        repairDatabase(join(jf, "data", "jellyfin.db"));
      },
    },
    {
      id: "aiostreams",
      command: b.node,
      args: [
        "--max-semi-space-size=8",
        "--disable-warning=ExperimentalWarning",
        "--import",
        new URL("./loopback.ts", import.meta.url).href,
        // Windows: links between AIOStreams' packages cannot be shipped in an installer; this finds them without
        ...(process.platform === "win32" ? ["--import", new URL("./aiostreams-windows.ts", import.meta.url).href] : []),
        // trusts what the computer trusts: a virus scanner or a company network that looks into encrypted connections
        "--use-system-ca",
        join(b.aiostreams, "packages", "server", "dist", "server.js"),
      ],
      cwd: aio,
      env: {
        ...baseEnv(),
        NODE_ENV: "production",
        PORT: String(ports.aiostreams),
        BASE_URL: url(ports.aiostreams),
        INTERNAL_URL: url(ports.aiostreams),
        // encrypts stored user configs: generated once, never rotated
        SECRET_KEY: secrets.aiostreamsSecret(),
        // in its working folder: it takes this for a URL, and a space in a path would become %20 in the folder's name
        DATABASE_URI: "sqlite://./db.sqlite",
        DISK_CACHE_DIR: join(d.cache, "aiostreams"),
        FFPROBE_PATH: b.ffprobe,
        // AIOStreams refuses add-ons at private addresses; who runs one at home can allow them for all of its requests
        ...(process.env.LOGE_DESKTOP_PRIVATE_ADDONS === "1" ? { ALLOW_PRIVATE_URLS: "true" } : {}),
      },
      settings: () => ({ ANIME_DB_LEVEL_OF_DETAIL: wantsAnime(d.data) ? "required" : "none" }),
      health: `${url(ports.aiostreams)}/api/v1/status`,
      prepare: () => {
        for (const p of [aio, join(d.cache, "aiostreams")]) mkdirSync(p, { recursive: true, mode: 0o700 });
        // Ended while it loads its data sets, it leaves lock files, and the next one waits five minutes for them. Nobody else
        // works in this folder.
        for (const f of readdirSync(aio, { recursive: true, encoding: "utf8" }))
          if (f.endsWith(".lock")) rmSync(join(aio, f), { force: true });
      },
    },
    {
      id: "player",
      command: b.node,
      args: ["--disable-warning=ExperimentalWarning", fileURLToPath(new URL("../main.ts", import.meta.url)), "player"],
      cwd: player,
      env: {
        ...baseEnv(),
        NODE_ENV: "production",
        LOGE_PLAYER_HOST: HOST,
        LOGE_PLAYER_PORT: String(ports.player),
        LOGE_PLAYER_INTERNAL_PORT: String(ports.playerInternal),
        LOGE_PLAYER_DATA: player,
        LOGE_PLAYER_TOKEN: secrets.get(PLAYER_TOKEN, () => hex(32)),
        // makes it the desktop edition: it answers to its own address only, and its pages know the way to the settings
        LOGE_PLAYER_PANEL: url(ports.panel),
      },
      health: `${url(ports.player)}/api/health/live`,
      prepare: () => {
        mkdirSync(player, { recursive: true, mode: 0o700 });
      },
    },
  ];
}
