// Read-only container inspection, service-specific metadata and mount mapping.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { NETWORK } from "../catalog.ts";
import type { Adoptable } from "../config.ts";
import type { Docker } from "../docker.ts";
import { HELPER_LABEL } from "../helpers.ts";

/** What a container is, by its image. qBittorrent is only reported (Loge cannot read its login); the rest can be adopted. */
export type Kind = Adoptable | "qbittorrent";

const IMAGES: [Kind, RegExp][] = [
  ["jellyfin", /^(jellyfin|linuxserver|hotio)\/jellyfin$/],
  ["sonarr", /^(linuxserver|hotio)\/sonarr$/],
  ["radarr", /^(linuxserver|hotio)\/radarr$/],
  ["prowlarr", /^(linuxserver|hotio)\/prowlarr$/],
  ["qbittorrent", /^((linuxserver|hotio)\/qbittorrent|qbittorrentofficial\/qbittorrent-nox)$/],
  ["bazarr", /^(linuxserver|hotio)\/bazarr$/],
  ["seerr", /^(seerr-team\/seerr|fallenbagel\/jellyseerr|sct\/overseerr|(linuxserver|hotio)\/(overseerr|jellyseerr))$/],
];

export const TITLES: Record<Kind, string> = {
  jellyfin: "Jellyfin",
  sonarr: "Sonarr",
  radarr: "Radarr",
  prowlarr: "Prowlarr",
  qbittorrent: "qBittorrent",
  bazarr: "Bazarr",
  seerr: "Seerr",
};

/** The requests app by its own name: Seerr and Jellyseerr work with Jellyfin, Overseerr with Plex only. */
export const seerrName = (image: string) => {
  const repo = imageRepo(image);
  return repo.endsWith("overseerr") ? "Overseerr" : repo.endsWith("jellyseerr") ? "Jellyseerr" : "Seerr";
};

/**
 * Default port, a health path that needs no login, and a path only a valid API key opens (with the header it goes in).
 */
export const FACTS: Record<Adoptable, { port: number; health: string; probe: string; header: string }> = {
  jellyfin: { port: 8096, health: "/health", probe: "/System/Info", header: "Authorization" },
  sonarr: { port: 8989, health: "/ping", probe: "/api/v3/system/status", header: "X-Api-Key" },
  radarr: { port: 7878, health: "/ping", probe: "/api/v3/system/status", header: "X-Api-Key" },
  prowlarr: { port: 9696, health: "/ping", probe: "/api/v1/system/status", header: "X-Api-Key" },
  bazarr: { port: 6767, health: "/api/system/ping", probe: "/api/system/status", header: "X-API-KEY" },
  seerr: { port: 5055, health: "/api/v1/status", probe: "/api/v1/settings/main", header: "X-Api-Key" },
};

export const adoptedHealth = (id: Adoptable) => FACTS[id].health;

/** `lscr.io/linuxserver/radarr:6.4@sha256:…` → `linuxserver/radarr`: registry, tag and digest dropped. */
export function imageRepo(ref: string): string {
  const parts = (ref.toLowerCase().split("@")[0] ?? "").split("/");
  if (parts.length > 1 && /[.:]|^localhost$/.test(parts[0] ?? "")) parts.shift();
  let r = parts.join("/");
  const colon = r.lastIndexOf(":");
  if (colon > r.lastIndexOf("/")) r = r.slice(0, colon);
  return r.startsWith("library/") ? r.slice(8) : r;
}

export const kindOf = (image: string): Kind | undefined => IMAGES.find(([, re]) => re.test(imageRepo(image)))?.[0];

// ------------------------------------------------------------------ what Docker says about a container

export interface Mount {
  Type: string;
  Name?: string;
  Source: string;
  Destination: string;
  RW?: boolean;
}

interface Net {
  IPAddress?: string;
  Gateway?: string;
  Aliases?: string[] | null;
  DNSNames?: string[] | null;
}

export interface Inspect {
  Id: string;
  Name: string;
  Config: { Image: string; Env?: string[] | null; Labels?: Record<string, string> | null; User?: string };
  State: { Running: boolean; Status: string; StartedAt?: string };
  HostConfig?: { NetworkMode?: string };
  Mounts?: Mount[] | null;
  NetworkSettings?: {
    Networks?: Record<string, Net> | null;
    Ports?: Record<string, { HostIp: string; HostPort: string }[] | null> | null;
  };
}

/** The part of the Docker client adoption uses. The report needs only the reads. */
export type AdoptDocker = Pick<Docker, "listContainers" | "call" | "raw" | "readFile">;

export async function inspectFull(docker: AdoptDocker, name: string): Promise<Inspect | undefined> {
  const res = await docker.raw("GET", `/containers/${encodeURIComponent(name)}/json`);
  if (res.status === 404) return undefined;
  if (res.status !== 200) throw new Error(`inspect ${name}: ${res.status} ${res.body.toString().slice(0, 200)}`);
  return JSON.parse(res.body.toString("utf8")) as Inspect;
}

export const nameOf = (i: Inspect) => i.Name.replace(/^\//, "");
export const env = (i: Inspect, key: string) =>
  (i.Config.Env ?? []).find((e) => e.startsWith(`${key}=`))?.slice(key.length + 1) || undefined;
export const isLoge = (labels: Record<string, string> | null | undefined) =>
  labels?.["loge.managed"] === "true" || labels?.[HELPER_LABEL] === "true";

// ------------------------------------------------------------------ API keys and ports from the container's own files

export interface Facts {
  /** port the service listens on inside its container */
  port: number;
  /** URL base ("" or "/radarr") */
  urlBase: string;
  /** API keys found in its files, best first */
  keys: string[];
  /** where the keys came from, or why there are none */
  keyFrom: string;
  /** why Loge cannot use this container at all (a requests app that is not set up, or not on Jellyfin) */
  blocked?: string;
}

/** `<Port>`, `<UrlBase>` and `<ApiKey>` of an *arr app's config.xml. */
export function parseArrConfig(xml: string): { port?: number; urlBase?: string; key?: string } {
  const tag = (t: string) => new RegExp(`<${t}>([^<]*)</${t}>`, "i").exec(xml)?.[1]?.trim();
  const port = Number(tag("Port"));
  const base = tag("UrlBase");
  return {
    port: Number.isInteger(port) && port > 0 ? port : undefined,
    urlBase: base ? `/${base.replace(/^\/+|\/+$/g, "")}` : undefined,
    key: tag("ApiKey") || undefined,
  };
}

async function arrFacts(docker: AdoptDocker, id: "sonarr" | "radarr" | "prowlarr", i: Inspect): Promise<Facts> {
  const P = id.toUpperCase();
  let file: ReturnType<typeof parseArrConfig> = {};
  let why = "";
  try {
    const buf = await docker.readFile(i.Id, "/config/config.xml");
    if (buf) file = parseArrConfig(buf.toString("utf8"));
    else why = "no /config/config.xml in the container";
  } catch (e) {
    why = (e as Error).message;
  }
  const envKey = env(i, `${P}__AUTH__APIKEY`);
  const envBase = env(i, `${P}__SERVER__URLBASE`);
  const key = envKey ?? file.key;
  return {
    port: Number(env(i, `${P}__SERVER__PORT`)) || file.port || FACTS[id].port,
    urlBase: envBase ? `/${envBase.replace(/^\/+|\/+$/g, "")}` : (file.urlBase ?? ""),
    keys: key ? [key] : [],
    keyFrom: envKey
      ? `its environment (${P}__AUTH__APIKEY)`
      : key
        ? "its config.xml"
        : `not readable (${why || "config.xml has no ApiKey"})`,
  };
}

/** Jellyfin keeps its API keys in its database; a copy of the file (and its WAL) is read, never the live one. */
export async function jellyfinDbKeys(docker: AdoptDocker, i: Inspect): Promise<{ keys: string[]; why: string }> {
  const dirs = [...new Set([env(i, "JELLYFIN_DATA_DIR"), "/config", "/config/data"].filter((d): d is string => !!d))];
  let why = "no jellyfin.db found below /config";
  for (const dir of dirs) {
    const path = `${dir.replace(/\/+$/, "")}/data/jellyfin.db`;
    const tmp = mkdtempSync(join(tmpdir(), "loge-jf-"));
    try {
      const db = await docker.readFile(i.Id, path);
      if (!db) continue;
      writeFileSync(join(tmp, "j.db"), db);
      const wal = await docker.readFile(i.Id, `${path}-wal`).catch(() => null);
      if (wal) writeFileSync(join(tmp, "j.db-wal"), wal);
      const { DatabaseSync } = await import("node:sqlite");
      const sql = new DatabaseSync(join(tmp, "j.db"));
      try {
        const rows = sql.prepare("SELECT AccessToken, Name FROM ApiKeys").all() as {
          AccessToken: string;
          Name: string;
        }[];
        // Loge's own key first (from an earlier adoption)
        const keys = rows
          .sort((a, b) => Number(b.Name === "loge") - Number(a.Name === "loge"))
          .map((r) => r.AccessToken)
          .filter(Boolean);
        return { keys, why: keys.length ? "" : "Jellyfin has no API key yet" };
      } finally {
        sql.close();
      }
    } catch (e) {
      why = `${path}: ${(e as Error).message}`;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return { keys: [], why };
}

/** Seerr's MediaServerType: only a requests app connected to a Jellyfin can work with Loge. */
const SEERR_SERVERS: Record<number, string> = { 1: "Plex", 2: "Jellyfin", 3: "Emby" };

interface SeerrFile {
  main?: { apiKey?: string; mediaServerType?: number };
  public?: { initialized?: boolean };
  jellyfin?: { ip?: string; serverId?: string };
}

/**
 * The requests app keeps its API key in settings.json: /app/config in the official images (Seerr, Jellyseerr, Overseerr),
 * /config in linuxserver's and hotio's, or where CONFIG_DIRECTORY says. The same file says which media server it uses.
 */
async function seerrFacts(docker: AdoptDocker, i: Inspect): Promise<Facts> {
  const dirs = [...new Set([env(i, "CONFIG_DIRECTORY"), "/app/config", "/config"].filter((d): d is string => !!d))];
  let why = "no settings.json in the container";
  let file: SeerrFile | undefined;
  for (const dir of dirs) {
    try {
      const buf = await docker.readFile(i.Id, `${dir.replace(/\/+$/, "")}/settings.json`);
      if (!buf) continue;
      file = JSON.parse(buf.toString("utf8")) as SeerrFile;
      break;
    } catch (e) {
      why = (e as Error).message;
    }
  }
  const envKey = env(i, "API_KEY");
  const key = envKey ?? file?.main?.apiKey;
  const name = seerrName(i.Config.Image);
  const type = file?.main?.mediaServerType;
  // Overseerr's settings have no media server type: it only ever knew Plex
  const blocked =
    name === "Overseerr"
      ? "Overseerr works with Plex only, and Loge is built on Jellyfin: let Loge run its own Seerr"
      : file && file.public?.initialized === false
        ? `${name} has not been set up yet: finish its setup in the browser first, or let Loge run its own Seerr`
        : type !== undefined && type !== 2 && SEERR_SERVERS[type]
          ? `${name} is connected to ${SEERR_SERVERS[type]}, not to a Jellyfin: let Loge run its own Seerr`
          : undefined;
  return {
    port: Number(env(i, "PORT")) || FACTS.seerr.port,
    urlBase: "",
    keys: key ? [key] : [],
    keyFrom: envKey
      ? "its environment (API_KEY)"
      : key
        ? "its settings.json"
        : `not readable (${file ? "settings.json has no API key" : why})`,
    ...(blocked ? { blocked } : {}),
  };
}

/** Bazarr writes its API key, port and URL base into config/config.yaml below its data folder (/config in both images). */
export function parseBazarrConfig(text: string): { port?: number; urlBase?: string; key?: string } {
  const y = parseYaml(text) as { general?: { port?: unknown; base_url?: unknown }; auth?: { apikey?: unknown } } | null;
  const port = Number(y?.general?.port);
  const base = typeof y?.general?.base_url === "string" ? y.general.base_url.replace(/^\/+|\/+$/g, "") : "";
  const key = y?.auth?.apikey;
  return {
    port: Number.isInteger(port) && port > 0 ? port : undefined,
    urlBase: base ? `/${base}` : undefined,
    key: typeof key === "string" && key ? key : undefined,
  };
}

async function bazarrFacts(docker: AdoptDocker, i: Inspect): Promise<Facts> {
  let file: ReturnType<typeof parseBazarrConfig> = {};
  let why = "";
  try {
    const buf = await docker.readFile(i.Id, "/config/config/config.yaml");
    if (buf) file = parseBazarrConfig(buf.toString("utf8"));
    else why = "no /config/config/config.yaml in the container";
  } catch (e) {
    why = (e as Error).message;
  }
  return {
    port: file.port ?? FACTS.bazarr.port,
    urlBase: file.urlBase ?? "",
    keys: file.key ? [file.key] : [],
    keyFrom: file.key ? "its config.yaml" : `not readable (${why || "config.yaml has no API key"})`,
  };
}

/** The panel asks for a report on every change of the selection; a Jellyfin database is not copied each time. */
const dbCache = new Map<string, { at: number; facts: Facts }>();

/** Port, URL base and API keys from the container's own files; `keys: false` skips Jellyfin's database copy. */
export async function facts(
  docker: AdoptDocker,
  id: Adoptable,
  i: Inspect,
  opts: { keys?: boolean } = {},
): Promise<Facts> {
  if (id === "seerr") return seerrFacts(docker, i);
  if (id === "bazarr") return bazarrFacts(docker, i);
  if (id !== "jellyfin") return arrFacts(docker, id, i);
  const plain = { port: 8096, urlBase: "" };
  if (opts.keys === false) return { ...plain, keys: [], keyFrom: "not read" };
  const ck = `${i.Id}@${i.State.StartedAt ?? ""}`;
  const hit = dbCache.get(ck);
  if (hit && Date.now() - hit.at < 60_000) return hit.facts;
  const { keys, why } = await jellyfinDbKeys(docker, i);
  const f: Facts = {
    ...plain,
    keys,
    keyFrom: keys.length ? "its database" : `not readable (${why}); paste one in the panel`,
  };
  dbCache.set(ck, { at: Date.now(), facts: f });
  return f;
}

// ------------------------------------------------------------------ how Loge reaches a container

export interface Route {
  /** Loge may attach it to its network (not for host or another container's network) */
  canConnect: boolean;
  /** already on the loge network: the name it answers to there */
  onLoge?: string;
  /** every name it answers to on the loge network */
  logeNames: string[];
  /** host port the service port is published on (not loopback-only) */
  hostPort?: number;
  /** the host network: the service port is a host port */
  hostNetwork: boolean;
}

export function routeOf(i: Inspect, port: number): Route {
  const mode = i.HostConfig?.NetworkMode ?? "default";
  const hostNetwork = mode === "host";
  const nets = i.NetworkSettings?.Networks ?? {};
  const loge = nets[NETWORK];
  const binds = i.NetworkSettings?.Ports?.[`${port}/tcp`] ?? [];
  const pub = binds.find((b) => b.HostPort && !/^(127\.|::1$)/.test(b.HostIp));
  return {
    canConnect: !hostNetwork && !mode.startsWith("container:") && mode !== "none",
    onLoge: loge ? (loge.Aliases?.[0] ?? loge.DNSNames?.[0] ?? nameOf(i)) : undefined,
    logeNames: loge ? [...new Set([...(loge.Aliases ?? []), ...(loge.DNSNames ?? []), nameOf(i)])] : [],
    hostPort: hostNetwork ? port : pub ? Number(pub.HostPort) : undefined,
    hostNetwork,
  };
}

/**
 * A path inside Loge's containers (/media/Movies) as another container sees it, through the mounts both have of the same
 * host folder or volume; undefined when that container does not see it.
 */
export function mapPath(logeMounts: string[], theirs: Mount[], p: string): string | undefined {
  const sorted = [...theirs].sort((a, b) => b.Source.length - a.Source.length);
  for (const m of logeMounts) {
    const [src = "", dst = ""] = m.split(":");
    if (p !== dst && !p.startsWith(`${dst}/`)) continue;
    const rest = p.slice(dst.length);
    if (src.startsWith("/")) {
      const host = `${src.replace(/\/+$/, "")}${rest}`;
      const t = sorted.find(
        (x) =>
          x.Type === "bind" &&
          (host === x.Source.replace(/\/+$/, "") || host.startsWith(`${x.Source.replace(/\/+$/, "")}/`)),
      );
      if (t) return `${t.Destination.replace(/\/+$/, "")}${host.slice(t.Source.replace(/\/+$/, "").length)}`;
    } else {
      const t = sorted.find((x) => x.Type === "volume" && x.Name === src);
      if (t) return `${t.Destination.replace(/\/+$/, "")}${rest}`;
    }
  }
  return undefined;
}
