// Jellyfin: startup wizard, API key, libraries, Gelato plugin.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { endpoints, jellyfinPath } from "../adopt.ts";
import { NETWORK, versions } from "../catalog.ts";
import { downloadsAdopted, storageLayout } from "../config.ts";
import { type Ctx, done, type Outcome, ok, WARNING } from "../ctx.ts";
import { cardFor, type Decoders, decodersFrom, type Gpu, renderNode, scanDrm } from "../hardware.ts";
import { http, json, sleep, until } from "../http.ts";
import { arrApps } from "../plugins/meta.ts";
import { cmpVersion } from "../version.ts";
import { arrClient } from "./arr.ts";
import { apiKey, comesUp, jfHeaders, ready } from "./jellyfin-users.ts";

export * from "./jellyfin-users.ts";

/**
 * Loge pins plugin versions per release, so Jellyfin's own "Update Plugins" task gets no triggers. Left on, it updates a
 * plugin right after install and Jellyfin ends up with two copies that both fail to load.
 */
export async function pluginUpdatesOff(ctx: Ctx): Promise<Outcome> {
  const J = ctx.url("jellyfin");
  const h = jfHeaders(await apiKey(ctx));
  const tasks = await json<{ Id: string; Key: string; Triggers: unknown[] }[]>(`${J}/ScheduledTasks`, { headers: h });
  const t = tasks.find((x) => x.Key === "PluginUpdates");
  if (!t) return ok("no plugin update task");
  if (!t.Triggers.length) return ok("off");
  await json(`${J}/ScheduledTasks/${t.Id}/Triggers`, { headers: h, body: [] });
  return done("automatic plugin updates off");
}

/** Restart the Jellyfin Loge runs itself: its container, or its process in Loge Desktop. */
async function restartOwn(ctx: Ctx): Promise<void> {
  if (ctx.native) return ctx.native.restart("jellyfin");
  const id = ctx.container("jellyfin");
  if (!id) throw new Error("jellyfin container unknown");
  await ctx.docker.restart(id);
}

/** Wait for Jellyfin after a restart. */
async function back(ctx: Ctx): Promise<void> {
  await sleep(3000);
  await until(
    "jellyfin back",
    async () => {
      await comesUp(ctx);
      return (await http(`${ctx.url("jellyfin")}/health`, { timeoutMs: 5000 })).text === "Healthy";
    },
    180_000,
  );
}

/** Private IPv4 networks: what Jellyfin takes for "at home" by default, written out so exceptions can follow. */
const HOME_NETWORKS = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];

/**
 * What Jellyfin's network settings must say behind Loge's Caddy:
 * - `KnownProxies`: the loge network, where Caddy lives. Jellyfin then takes the visitor's address from Caddy's
 *   X-Forwarded-For instead of seeing Caddy itself (always "at home") as every client.
 * - `LocalNetworkSubnets`: the private IPv4 networks, minus the addresses the user listed as remote (`!address`, e.g. a
 *   tailnet subnet router's LAN address). Everything else is remote: tailnet addresses (100.64.0.0/10 and Tailscale's
 *   IPv6 range) among them, which Serve reports for its visitors. With an own domain also minus the gateway of the loge
 *   network: Docker passes a visitor over IPv6 on with that address, and there such a visitor can be anyone. The player
 *   holds the same line (src/player/household.ts).
 * - remote access stays allowed, or exactly those visitors would be locked out.
 */
export function networkSettings(subnets: string[], remote: string[]): Record<string, unknown> {
  return {
    KnownProxies: [...subnets].sort(),
    LocalNetworkSubnets: [...HOME_NETWORKS, ...[...new Set(remote)].sort().map((r) => `!${r}`)],
    EnableRemoteAccess: true,
  };
}

/**
 * Loge's own Jellyfin behind Loge's Caddy sees the real client address, so tailnet visitors (and the addresses listed
 * under access.remote) count as away from home: the apps' "Auto" quality measures the line, and a remote bitrate limit
 * applies. Jellyfin reads its known proxies at start (and is not relied on to re-read its local networks while it
 * runs), so a change of either restarts it once.
 */
export async function clientAddresses(ctx: Ctx): Promise<Outcome> {
  const J = ctx.url("jellyfin");
  const h = jfHeaders(await apiKey(ctx));
  const net = await ctx.docker.call<{ IPAM?: { Config?: { Subnet?: string; Gateway?: string }[] | null } }>(
    "GET",
    `/networks/${NETWORK}`,
  );
  const subnets = (net.IPAM?.Config ?? []).map((x) => x.Subnet).filter((x): x is string => !!x);
  if (!subnets.length) throw new Error(`the Docker network ${NETWORK} has no subnet`);
  const { mode, remote } = ctx.config.access;
  const gateways = (net.IPAM?.Config ?? []).flatMap((x) => (x.Gateway && !x.Gateway.includes(":") ? [x.Gateway] : []));
  const want = networkSettings(subnets, mode === "domain" ? [...remote, ...gateways] : remote);
  const cur = await json<Record<string, unknown>>(`${J}/System/Configuration/network`, { headers: h });
  const same = (k: string) =>
    JSON.stringify(Array.isArray(cur[k]) ? [...(cur[k] as string[])].sort() : cur[k]) ===
    JSON.stringify(Array.isArray(want[k]) ? [...(want[k] as string[])].sort() : want[k]);
  const diff = Object.keys(want).filter((k) => !same(k));
  const n = remote.length;
  const what = `the real client address from Caddy; ${n ? `${n} listed address${n === 1 ? "" : "es"} and ` : ""}tailnet visitors count as away from home`;
  if (!diff.length) return ok(what);
  await json(`${J}/System/Configuration/network`, { headers: h, body: { ...cur, ...want } });
  if (!diff.includes("KnownProxies") && !diff.includes("LocalNetworkSubnets")) return done(what);
  await restartOwn(ctx);
  await back(ctx);
  await ready(ctx);
  return done(`${what} (restarted Jellyfin once)`);
}

interface VirtualFolder {
  Name: string;
  Locations: string[];
  CollectionType?: string;
  ItemId: string;
  LibraryOptions?: Record<string, unknown>;
}

/** `key` when the caller has checked it already: apiKey() asks Jellyfin each time. */
export async function virtualFolders(ctx: Ctx, key?: string): Promise<VirtualFolder[]> {
  key ??= await apiKey(ctx);
  return json<VirtualFolder[]>(`${ctx.url("jellyfin")}/Library/VirtualFolders`, { headers: jfHeaders(key) });
}

export async function addLibrary(
  ctx: Ctx,
  name: string,
  type: "movies" | "tvshows",
  path: string,
  options: Record<string, unknown> = {},
) {
  const key = await apiKey(ctx);
  const q = new URLSearchParams({ name, collectionType: type, paths: path, refreshLibrary: "false" });
  await json(`${ctx.url("jellyfin")}/Library/VirtualFolders?${q}`, {
    headers: jfHeaders(key),
    body: { LibraryOptions: { EnableRealtimeMonitor: true, PathInfos: [{ Path: path }], ...options } },
  });
}

export async function libraries(ctx: Ctx): Promise<Outcome> {
  const st = storageLayout(ctx.config);
  const apps = arrApps(ctx.config.content);
  // An adopted Jellyfin keeps its own libraries; with Loge's own downloads it gets one per kind on Loge's folders, at the
  // path where it mounts them. With the user's own Sonarr/Radarr the local libraries are all theirs.
  // Loge Desktop only streams: no folders of its own.
  const adopted = !!ctx.config.adopt?.jellyfin;
  const none = adopted && (downloadsAdopted(ctx.config) || !ctx.config.plugins.includes("downloads"));
  const local = none || ctx.native ? [] : apps;
  const at = (p: string) => {
    const m = jellyfinPath(ctx, p);
    if (!m)
      throw new Error(
        `your Jellyfin (${endpoints(ctx.store).jellyfin?.name ?? "adopted"}) does not see ${p} (Loge's media folder ${ctx.config.storage.media}): mount it there, or use a media folder it sees`,
      );
    return m;
  };
  const suffix = adopted ? " (Loge)" : "";
  const want = [
    ...(local.includes("radarr") ? [{ name: `Movies${suffix}`, type: "movies" as const, path: at(st.movies) }] : []),
    ...(local.includes("sonarr") ? [{ name: `Shows${suffix}`, type: "tvshows" as const, path: at(st.tv) }] : []),
  ];
  const key = await apiKey(ctx);
  const have = await virtualFolders(ctx, key);
  const added: string[] = [];
  for (const w of want) {
    if (have.some((f) => f.Locations.includes(w.path))) continue;
    await addLibrary(ctx, w.name, w.type, w.path);
    added.push(w.name);
  }
  // Stream libraries are Gelato's virtual folders (no files of the user's): when streaming or that kind of content is
  // off, they would only show titles that cannot play.
  const streams = ctx.config.plugins.includes("streaming");
  const { movies, series } = gelatoFolders(ctx);
  const keep = [
    ...(streams && apps.includes("radarr") ? [movies] : []),
    ...(streams && apps.includes("sonarr") ? [series] : []),
  ];
  for (const f of have) {
    const gelato = f.Locations.some((l) => l === movies || l === series);
    if (!gelato || f.Locations.some((l) => keep.includes(l))) continue;
    await removeLibrary(ctx, key, f.Name);
    added.push(`removed ${f.Name}`);
  }
  return added.length
    ? done(added.join(", "))
    : ok(want.map((w) => w.name).join(", ") || (adopted ? "your own libraries" : "none needed"));
}

interface Plugin {
  Name: string;
  Id: string;
  Version: string;
  Status: string;
}

/** The active (or newest) entry of a plugin; Jellyfin lists superseded versions next to the new one. */
export async function plugin(ctx: Ctx, name: string): Promise<Plugin | undefined> {
  const key = await apiKey(ctx);
  const list = (await json<Plugin[]>(`${ctx.url("jellyfin")}/Plugins`, { headers: jfHeaders(key) })).filter(
    (p) => p.Name === name,
  );
  return list.find((p) => p.Status === "Active") ?? list.sort((a, b) => cmpVersion(b.Version, a.Version))[0];
}

/**
 * Install a plugin from its repository, restart Jellyfin once, and wait until the plugin reports Active.
 * The pinned version is a minimum: Jellyfin's own plugin updates (compatible ABI only) are kept, never downgraded.
 */
export async function installPlugin(ctx: Ctx, id: keyof typeof versions.jellyfinPlugins): Promise<Outcome> {
  const p = versions.jellyfinPlugins[id];
  if (!p) throw new Error(`unknown plugin ${id}`);
  const J = ctx.url("jellyfin");
  const key = await apiKey(ctx);
  const h = jfHeaders(key);
  const cur = await plugin(ctx, p.name);
  if (cur?.Status === "Active" && cmpVersion(cur.Version, p.version) >= 0) return ok(`${p.name} ${cur.Version} active`);

  if (!cur || cmpVersion(cur.Version, p.version) < 0) {
    const repos = await json<{ Name: string; Url: string; Enabled: boolean }[]>(`${J}/Repositories`, { headers: h });
    if (!repos.some((r) => r.Url === p.repository)) {
      await json(`${J}/Repositories`, {
        headers: h,
        body: [...repos, { Name: p.name, Url: p.repository, Enabled: true }],
      });
    }
    const q = new URLSearchParams({ version: p.version, repositoryUrl: p.repository });
    await json(`${J}/Packages/Installed/${encodeURIComponent(p.name)}?${q}`, { method: "POST", headers: h });
    await until(
      `${p.name} downloaded`,
      async () => {
        await comesUp(ctx);
        const x = await plugin(ctx, p.name);
        return x && cmpVersion(x.Version, p.version) >= 0 ? x : undefined;
      },
      180_000,
    );
  }
  // Jellyfin loads new plugins only on start ("Restart" = installed, waiting for one). An adopted Jellyfin restarts
  // itself through its API (as Dashboard → Restart does); Loge never restarts a container it did not create.
  if (ctx.config.adopt?.jellyfin) await json(`${J}/System/Restart`, { method: "POST", headers: h });
  else await restartOwn(ctx);
  await back(ctx);
  const after = await until(
    `${p.name} active`,
    async () => {
      await comesUp(ctx);
      const x = await plugin(ctx, p.name);
      return x?.Status === "Active" ? x : undefined;
    },
    60_000,
  );
  return done(`${p.name} ${after.Version} active (restarted Jellyfin)`);
}

/** The folders of the two stream libraries, as Jellyfin sees them. */
function gelatoFolders(ctx: Pick<Ctx, "native">): { movies: string; series: string } {
  const base = ctx.native?.dataDir("jellyfin") ?? "/config";
  return { movies: join(base, "gelato", "movies"), series: join(base, "gelato", "series") };
}

/**
 * Jellyfin's scan passes over an empty folder. Gelato puts this file into its folders for that, but only when it first
 * looks for them; the same name and text, so that it takes the file for its own and removes it when it wants to.
 */
const SEED = {
  name: "stub.txt",
  text: "This is a seed file created by Gelato so that library scans are triggered. Do not remove.",
};

function seed(folders: string[]): void {
  for (const d of folders) writeFileSync(join(d, SEED.name), SEED.text);
}

/**
 * Scan the libraries and wait for the end, at most half a minute: empty ones take a second. False when it was not through by
 * then; nothing breaks without.
 */
async function scan(ctx: Ctx): Promise<boolean> {
  const J = ctx.url("jellyfin");
  const req = { headers: jfHeaders(await apiKey(ctx)), timeoutMs: 10_000 };
  interface Task {
    Key: string;
    LastExecutionResult?: { EndTimeUtc?: string; Status?: string };
  }
  const last = async () =>
    (await json<Task[]>(`${J}/ScheduledTasks`, req)).find((t) => t.Key === "RefreshLibrary")?.LastExecutionResult;
  const end = Date.now() + 30_000;
  const before = (await last())?.EndTimeUtc;
  await json(`${J}/Library/Refresh`, { ...req, method: "POST" });
  while (Date.now() < end) {
    const now = await last().catch(() => undefined);
    if (now?.EndTimeUtc && now.EndTimeUtc !== before) {
      if (now.Status && now.Status !== "Completed") throw new Error(`the library scan ended as "${now.Status}"`);
      return true;
    }
    await sleep(500);
  }
  ctx.log("jellyfin: the library scan is still running; the search finds films once it is through");
  return false;
}

/**
 * Whether Jellyfin has these folders in a library yet. One added without a scan is not, and Gelato then skips every
 * search ("No movie folder found … rescan") until Jellyfin scans its libraries.
 */
export async function foldersKnown(ctx: Ctx, paths: string[], key?: string): Promise<boolean> {
  key ??= await apiKey(ctx);
  const known = await json<string[]>(`${ctx.url("jellyfin")}/Library/PhysicalPaths`, {
    headers: jfHeaders(key),
    timeoutMs: 10_000,
  });
  return paths.every((p) => known.includes(p));
}

/** When Loge last started a scan for stream folders Jellyfin did not know. */
const SCAN_STARTED = "jellyfin.gelatoScanStarted";
/** A scan that did not make them known would not do it again soon: the next one waits this long. */
const RESCAN_AFTER_MS = 6 * 3_600_000;

/** Whether Jellyfin scans its libraries right now. */
async function scanning(ctx: Ctx, key: string): Promise<boolean> {
  const tasks = await json<{ Key: string; State?: string }[]>(`${ctx.url("jellyfin")}/ScheduledTasks`, {
    headers: jfHeaders(key),
    timeoutMs: 10_000,
  });
  return tasks.find((t) => t.Key === "RefreshLibrary")?.State === "Running";
}

/**
 * Start Jellyfin's scan of all libraries and return without waiting: on a server with films the whole scan takes far
 * longer than an Apply may wait, while the stream folders are known within seconds of its start. "running" when Jellyfin
 * scans already, "recent" when Loge started one less than six hours ago.
 */
export async function startScan(ctx: Ctx, key?: string): Promise<"started" | "running" | "recent"> {
  key ??= await apiKey(ctx);
  const J = ctx.url("jellyfin");
  const req = { headers: jfHeaders(key), timeoutMs: 10_000 };
  if (await scanning(ctx, key)) return "running";
  const at = ctx.store.get<number>(SCAN_STARTED);
  if (typeof at === "number" && Date.now() - at < RESCAN_AFTER_MS) return "recent";
  await json(`${J}/Library/Refresh`, { ...req, method: "POST" });
  ctx.store.set(SCAN_STARTED, Date.now());
  return "started";
}

/** Through `json()` like every other call: its timeout, no redirects, and the usual `DELETE /path → status` message. */
async function removeLibrary(ctx: Ctx, key: string, name: string): Promise<void> {
  const q = new URLSearchParams({ name, refreshLibrary: "false" });
  await json(`${ctx.url("jellyfin")}/Library/VirtualFolders?${q}`, { method: "DELETE", headers: jfHeaders(key) });
}

/** Set from before a stream library is added until the scan for it is through: an Apply that failed between goes on there. */
const SCAN_DUE = "jellyfin.gelatoScan";
/** The names of the stream libraries. */
const MOVIES = "Movies (Stream)";
const SHOWS = "Shows (Stream)";

/** Add the two stream libraries, point Gelato at the AIOStreams manifest and set neutral playback defaults. */
export async function gelato(ctx: Ctx, manifest: string | undefined): Promise<Outcome> {
  if (!manifest) throw new Error("no AIOStreams user yet");
  if (ctx.config.adopt?.jellyfin && !endpoints(ctx.store).jellyfin?.onNetwork)
    throw new Error(
      "Gelato in your Jellyfin asks AIOStreams by name on the loge network: allow Loge to connect your Jellyfin to it (Existing stack)",
    );
  const J = ctx.url("jellyfin");
  const h = jfHeaders(await apiKey(ctx));
  const p = await plugin(ctx, "Gelato");
  if (p?.Status !== "Active") throw new Error("Gelato is not active");
  const changes: string[] = [];
  const added: string[] = [];
  const { movies, series } = gelatoFolders(ctx);

  if (ctx.native) {
    for (const d of [movies, series]) mkdirSync(d, { recursive: true });
  } else {
    const id = ctx.container("jellyfin");
    if (!id) throw new Error("jellyfin container unknown");
    // in an adopted Jellyfin as the user it runs as (linuxserver: PUID), so it can write there
    const user = ctx.config.adopt?.jellyfin ? endpoints(ctx.store).jellyfin?.user : undefined;
    const mk = await ctx.docker.exec(id, ["mkdir", "-p", movies, series], user);
    if (mk.code !== 0) throw new Error(`mkdir gelato folders: ${mk.output}`);
  }

  let have = await virtualFolders(ctx);
  // Loge Desktop's data folder was moved (another user name, another computer): its libraries still point to the old one
  // Only what Loge itself has made, by its name and its single folder.
  if (ctx.native)
    for (const [name, path] of [
      [MOVIES, movies],
      [SHOWS, series],
    ] as const) {
      const f = have.find((x) => x.Name === name);
      const [at = "", ...more] = f?.Locations ?? [];
      if (!f || more.length || at === path || !at.endsWith(path === movies ? "/gelato/movies" : "/gelato/series"))
        continue;
      await removeLibrary(ctx, await apiKey(ctx), f.Name);
      have = have.filter((x) => x !== f);
    }
  const gelatoFirst = (type: string) => ({
    TypeOptions: [
      { Type: type, MetadataFetchers: ["Gelato", "TheMovieDb"], ImageFetchers: ["Gelato", "TheMovieDb"] },
      ...(type === "Series"
        ? ["Season", "Episode"].map((t) => ({
            Type: t,
            MetadataFetchers: ["Gelato", "TheMovieDb"],
            ImageFetchers: ["Gelato", "TheMovieDb"],
          }))
        : []),
    ],
  });
  const apps = arrApps(ctx.config.content);
  for (const [name, type, path, item] of [
    [MOVIES, "movies", movies, "Movie"],
    [SHOWS, "tvshows", series, "Series"],
  ] as const) {
    if (!apps.includes(item === "Movie" ? "radarr" : "sonarr")) continue;
    if (have.some((f) => f.Locations.includes(path))) continue;
    if (ctx.native) ctx.store.set(SCAN_DUE, true);
    await addLibrary(ctx, name, type, path, gelatoFirst(item));
    added.push(name);
  }
  // A new library's folder is known to Jellyfin only after a scan, and Gelato, once configured, remembers for 10 seconds
  // that it is missing. A search in that time finds nothing, and Jellyfin's web app keeps showing the empty result. So
  // on Loge Desktop, which has no other libraries, first the scan, then the configuration. On a server Jellyfin scans all
  // libraries, which with films takes far longer than an Apply may wait: there the scan is started below and not waited for.
  if (ctx.native && ctx.store.get(SCAN_DUE)) {
    seed([movies, series]);
    // not through: the next Apply looks again
    if (await scan(ctx)) ctx.store.set(SCAN_DUE, undefined);
  }
  changes.push(...added);

  const cur = await json<Record<string, unknown>>(`${J}/Plugins/${p.Id}/Configuration`, { headers: h });
  const want: Record<string, unknown> = {
    Url: manifest,
    MoviePath: movies,
    SeriesPath: series,
    PlaybackFailover: true,
    FilterUnreleased: true,
    HideUnplayedSearchTitles: true,
    RemuxDbContribute: false,
  };
  if (Object.entries(want).some(([k, v]) => cur[k] !== v)) {
    await json(`${J}/Plugins/${p.Id}/Configuration`, { headers: h, body: { ...cur, ...want } });
    changes.push("config");
  }
  // After the configuration, which makes Gelato put its seed file into the folders (a scan passes over an empty one).
  // Also for a server set up before this, whose stream libraries were never scanned.
  const wanted = [...(apps.includes("radarr") ? [movies] : []), ...(apps.includes("sonarr") ? [series] : [])];
  let note = "";
  if (!ctx.native && wanted.length && !(await foldersKnown(ctx, wanted))) {
    const scan = await startScan(ctx);
    // not a change: it changes no setting, and the final test of a server set up before this must find nothing to change
    if (scan === "started") note = "library scan started";
    else
      ctx.log(
        `jellyfin: the stream libraries are not scanned yet (${scan === "running" ? "a library scan is running" : "Loge started a library scan less than six hours ago"})`,
      );
  }
  const say = (what: string) => [what, note].filter(Boolean).join(", ");
  return changes.length ? done(say(changes.join(", "))) : ok(say("manifest + stream libraries"));
}

/**
 * Jellyfin's own means against a full disk, both off by default: it then converts a whole film as fast as it can and keeps
 * all of it until the end. The throttle (files only) stays three minutes ahead, and what was watched more than twelve
 * minutes ago goes. Streams need more: src/stream-space.ts.
 */
const ROOM = { EnableThrottling: true, EnableSegmentDeletion: true };
const ROOM_KEY = "jellyfin.room";

/** The choice, card and Jellyfin the codecs were last set for: from then on they are the user's to change. */
const CODECS_KEY = "jellyfin.transcoding";
const VAINFO = "/usr/lib/jellyfin-ffmpeg/vainfo";

const codecFields = (d: Decoders) => ({
  HardwareDecodingCodecs: d.codecs,
  EnableDecodingColorDepth10Hevc: d.hevc10,
  EnableDecodingColorDepth10Vp9: d.vp9_10,
});
/** What Loge switches on when it cannot find out what the card decodes. */
const ALL: Decoders = {
  codecs: ["h264", "hevc", "mpeg2video", "vc1", "vp8", "vp9", "av1"],
  hevc10: true,
  vp9_10: true,
};

/** Asks the card through Jellyfin's own driver, in its container; a string says why there is no answer. */
async function decoders(ctx: Ctx, node: string): Promise<Decoders | string> {
  const id = ctx.container("jellyfin");
  if (!id) return "jellyfin container unknown";
  try {
    const { code, output } = await ctx.docker.exec(id, [VAINFO, "--display", "drm", "--device", node]);
    const found = decodersFrom(output);
    if (code === 0 && found.codecs.length) return found;
    return code === 0 ? "it names no decoder" : output.trim().split("\n").at(-1)?.trim() || `exit code ${code}`;
  } catch (e) {
    return (e as Error).message;
  }
}

/**
 * Hardware transcoding as chosen in setup (the device itself is passed in by the container spec), and room on the disk.
 * ROOM is set once for each Jellyfin: switched off there afterwards, it stays off. The two times are never touched.
 * The same goes for the codecs of a VAAPI or QSV card (CODECS_KEY). Type and device are checked every time.
 */
export async function transcoding(ctx: Ctx, gpus: Gpu[] = scanDrm()): Promise<Outcome> {
  const hw = ctx.config.hardware.transcode;
  const J = ctx.url("jellyfin");
  const h = jfHeaders(await apiKey(ctx));
  const cur = await json<Record<string, unknown>>(`${J}/System/Configuration/encoding`, { headers: h });
  const { Id: server } = await json<{ Id: string }>(`${J}/System/Info/Public`);
  const want: Record<string, unknown> = { HardwareAccelerationType: hw };
  let detail = hw === "none" ? "software (CPU)" : hw;
  let mark = ctx.store.get<string>(CODECS_KEY);
  if (hw !== "none") want.EnableHardwareEncoding = true;
  if (hw === "nvenc") {
    Object.assign(want, codecFields(ALL));
    mark = undefined;
  } else if (hw !== "none") {
    const node = renderNode(gpus, hw);
    const card = cardFor(gpus, hw);
    want.VaapiDevice = node;
    // only for a card Loge sees: a guess must not replace what Jellyfin finds by itself
    if (hw === "qsv" && card && "QsvDevice" in cur) want.QsvDevice = node;
    detail = `${hw} on ${node}`;
    const now = [server, hw, node, card?.id ?? ""].join(" ");
    if (mark !== now) {
      const found = await decoders(ctx, node);
      const unknown = typeof found === "string";
      Object.assign(want, codecFields(unknown ? ALL : found));
      // without an answer the next Apply asks again
      mark = unknown ? undefined : now;
      if (unknown)
        detail = `${WARNING}${detail}: Loge could not find out what this GPU decodes, so every codec is switched on (${found})`;
    }
    if (mark)
      detail += `: ${((want.HardwareDecodingCodecs ?? cur.HardwareDecodingCodecs ?? []) as string[]).join(", ")}`;
  }
  const first = ctx.store.get<string>(ROOM_KEY) !== server;
  if (first) Object.assign(want, ROOM);
  const same = Object.entries(want).every(([k, v]) => JSON.stringify(cur[k]) === JSON.stringify(v));
  if (!same) await json(`${J}/System/Configuration/encoding`, { headers: h, body: { ...cur, ...want } });
  if (first) ctx.store.set(ROOM_KEY, server);
  if (ctx.store.get<string>(CODECS_KEY) !== mark) ctx.store.set(CODECS_KEY, mark);
  return (same ? ok : done)(detail);
}

/** What Jellyfin plays as a film or an episode; other files alone (notes, pictures) are no reason to scan. */
const VIDEO = /\.(3gp|asf|avi|divx|flv|iso|m2ts|m4v|mk3d|mkv|mov|mp4|mpe?g|mts|ogm|ogv|strm|ts|vob|webm|wmv|wtv)$/i;
/** How many folders `hasVideo` opens at most: only a library with no title yet is looked at, so this is plenty. */
const LOOK_INTO = 40;

/**
 * Whether there is a video below a library folder, as Jellyfin itself sees it (also in the user's own Jellyfin, and on a
 * NAS): the folder, a film's or show's folder in it, and a show's seasons.
 */
async function hasVideo(J: string, h: Record<string, string>, folder: string): Promise<boolean> {
  let level = [folder];
  let left = LOOK_INTO;
  for (let depth = 0; depth < 3 && level.length; depth++) {
    const below: string[] = [];
    for (const path of level) {
      if (left-- <= 0) return false;
      const q = new URLSearchParams({ path, includeFiles: "true", includeDirectories: "true" });
      const entries = await json<{ Name: string; Path: string; Type: string }[]>(
        `${J}/Environment/DirectoryContents?${q}`,
        { headers: h, timeoutMs: 20_000 },
      ).catch(() => []); // gone meanwhile, or not readable for Jellyfin: nothing it could show either
      if (entries.some((e) => e.Type === "File" && VIDEO.test(e.Name))) return true;
      below.push(...entries.filter((e) => e.Type === "Directory" && !/^[.@#]/.test(e.Name)).map((e) => e.Path));
    }
    level = below;
  }
  return false;
}

/** When Loge last started a scan for files in a library that had no titles. */
const FILES_SCAN = "jellyfin.filesScanStarted";
/** Files Jellyfin makes no title of would start a scan every time: once it knows the folder, only this often. */
const FILES_AGAIN_MS = 3_600_000;

/**
 * The first titles of a library that was empty: Jellyfin does not find them by itself before its 12-hourly scan, also
 * with real-time monitoring on. It starts to watch a library's folder when a scan first takes the folder in, and a scan
 * passes over an empty one ("is inaccessible or empty, skipping", Jellyfin 12.2). Until then it neither sees new files
 * nor finds the folder when Sonarr or Radarr report an import into it. So while a library has no title and there are
 * files, from the *arr app or copied there by the user, scan once; from then on Jellyfin watches the folder.
 */
export async function firstImports(ctx: Ctx): Promise<Outcome> {
  const J = ctx.url("jellyfin");
  const key = await apiKey(ctx);
  const h = jfHeaders(key);
  const st = storageLayout(ctx.config);
  const folders = await virtualFolders(ctx, key);
  const scan: string[] = [];
  const apps = arrApps(ctx.config.content);
  const scanned = ctx.store.get<number>(FILES_SCAN);
  const again = typeof scanned !== "number" || Date.now() - scanned >= FILES_AGAIN_MS;
  let files = false;
  for (const [app, path, type] of [
    ["radarr", st.movies, "Movie"],
    ["sonarr", st.tv, "Series"],
  ] as const) {
    if (!apps.includes(app)) continue;
    const at = jellyfinPath(ctx, path);
    const lib = at ? folders.find((f) => f.Locations.includes(at)) : undefined;
    if (!at || !lib) continue;
    const n = await json<{ TotalRecordCount: number }>(
      `${J}/Items?ParentId=${lib.ItemId}&Recursive=true&IncludeItemTypes=${type}&Limit=0`,
      { headers: h },
    );
    if (n.TotalRecordCount > 0) continue;
    const c = arrClient(ctx, app);
    const has =
      app === "radarr"
        ? (await c.get<{ hasFile?: boolean }[]>("/movie")).some((m) => m.hasFile)
        : (await c.get<{ statistics?: { episodeFileCount?: number } }[]>("/series")).some(
            (s) => (s.statistics?.episodeFileCount ?? 0) > 0,
          );
    if (has) scan.push(lib.Name);
    else if ((again || !(await foldersKnown(ctx, [at], key))) && (await hasVideo(J, h, at))) {
      scan.push(lib.Name);
      files = true;
    }
  }
  if (!scan.length) return ok("libraries up to date");
  // asking again would stop the one that is going and start over
  if (await scanning(ctx, key)) return ok(`Jellyfin is scanning its libraries (${scan.join(", ")} still empty)`);
  // A refresh of the one library item does not pick up new files there; the full library scan does.
  await json(`${J}/Library/Refresh`, { method: "POST", headers: h });
  if (files) ctx.store.set(FILES_SCAN, Date.now());
  return done(`library scan for the first titles in ${scan.join(", ")}`);
}
