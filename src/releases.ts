// Discover releases and describe the running controller image. No swap or backup takes place here.
import { existsSync } from "node:fs";
import { versions } from "./catalog.ts";
import type { Docker } from "./docker.ts";
import { http } from "./http.ts";
import { pullOwn } from "./images.ts";
import { selfId } from "./reconcile.ts";
import type { Store } from "./secrets.ts";
import { cmpVersion } from "./version.ts";

type Versions = typeof versions;
const RELEASE = /^\d+\.\d+\.\d+$/;
const CHECK_KEY = "update.check";

// ------------------------------------------------------------------ image names and the registry

export interface ImageRef {
  registry: string;
  name: string;
  tag: string;
}

/** "ghcr.io/a/b:1.0" → ghcr.io, a/b, 1.0; "loge" → docker.io, library/loge, latest. */
export function parseRef(ref: string): ImageRef {
  const plain = ref.split("@")[0] ?? ref;
  const slash = plain.indexOf("/");
  const first = slash > 0 ? plain.slice(0, slash) : "";
  const own = !!first && (first.includes(".") || first.includes(":") || first === "localhost");
  const registry = own ? first : "docker.io";
  let name = own ? plain.slice(slash + 1) : plain;
  const colon = name.lastIndexOf(":");
  let tag = "latest";
  if (colon > name.lastIndexOf("/")) {
    tag = name.slice(colon + 1);
    name = name.slice(0, colon);
  }
  if (registry === "docker.io" && !name.includes("/")) name = `library/${name}`;
  return { registry, name, tag };
}

/** The repository as `docker pull` writes it (without docker.io/library/). */
export const repoOf = (r: ImageRef) =>
  r.registry === "docker.io" ? r.name.replace(/^library\//, "") : `${r.registry}/${r.name}`;

/**
 * Tags of an image repository, with the anonymous token most registries hand out for public images. Registries page
 * the list (ghcr.io: 100 per page, `Link: <…>; rel="next"`), so the pages are followed.
 */
export async function listTags(
  r: ImageRef,
  insecure: boolean,
  onClock: (offsetMs: number) => void = () => {},
): Promise<string[]> {
  const host = r.registry === "docker.io" ? "registry-1.docker.io" : r.registry;
  const origin = `${insecure ? "http" : "https"}://${host}`;
  let url: string | undefined = `${origin}/v2/${r.name}/tags/list?n=1000`;
  let auth: Record<string, string> = {};
  const tags: string[] = [];
  for (let page = 0; url && page < 100; page++) {
    const sent = Date.now();
    let res = await http(url, { timeoutMs: 20_000, headers: auth });
    if (page === 0) {
      const offset = clockOffset(res.headers, sent, Date.now());
      if (offset !== undefined) onClock(offset);
    }
    if (res.status === 401 && !auth.Authorization) {
      auth = { Authorization: `Bearer ${await bearer(res.headers.get("www-authenticate") ?? "", r.name)}` };
      res = await http(url, { timeoutMs: 20_000, headers: auth });
    }
    if (res.status !== 200)
      throw new Error(
        `${host} answered ${res.status} for the tags of ${r.name}${res.status === 401 || res.status === 403 ? " (a private image?)" : ""}`,
      );
    tags.push(...((JSON.parse(res.text) as { tags?: string[] | null }).tags ?? []));
    const next = /<([^>]+)>;\s*rel="?next"?/.exec(res.headers.get("link") ?? "")?.[1];
    url = next ? new URL(next, origin).toString() : undefined;
  }
  return tags;
}

/** How far the clock of whoever answered is ahead of this one, to the second. A cache's answer has an old date. */
function clockOffset(headers: Headers, sent: number, got: number): number | undefined {
  const theirs = Date.parse(headers.get("date") ?? "");
  if (Number.isNaN(theirs) || headers.has("age")) return undefined;
  return Math.round((theirs - (sent + got) / 2) / 1000) * 1000;
}

async function bearer(challenge: string, name: string): Promise<string> {
  const p = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  if (!/^bearer/i.test(challenge) || !p.realm) throw new Error(`the registry wants a login (${challenge || "-"})`);
  const u = new URL(p.realm);
  if (p.service) u.searchParams.set("service", p.service);
  u.searchParams.set("scope", p.scope ?? `repository:${name}:pull`);
  const res = await http(u.toString(), { timeoutMs: 20_000 });
  const j = res.status === 200 ? (JSON.parse(res.text) as { token?: string; access_token?: string }) : {};
  const t = j.token ?? j.access_token;
  if (!t) throw new Error(`no registry token (${res.status})`);
  return t;
}

/** Plain HTTP only where the Docker daemon itself was told the registry is insecure. */
async function insecure(docker: Docker, registry: string): Promise<boolean> {
  const info = await docker.call<{ RegistryConfig?: { IndexConfigs?: Record<string, { Secure?: boolean }> } }>(
    "GET",
    "/info",
  );
  return info.RegistryConfig?.IndexConfigs?.[registry]?.Secure === false;
}

// ------------------------------------------------------------------ the controller's own container

export interface Inspect {
  Id: string;
  Name: string;
  Image: string;
  Config: {
    Image: string;
    Env?: string[] | null;
    Cmd?: string[] | null;
    Entrypoint?: string[] | null;
    Labels?: Record<string, string> | null;
    User?: string;
    ExposedPorts?: Record<string, object> | null;
  };
  HostConfig: Record<string, unknown> & { Binds?: string[] | null; Mounts?: unknown[] | null };
  Mounts: { Type: string; Name?: string; Source: string; Destination: string }[];
  State: { Running: boolean; Status: string };
  NetworkSettings?: { Networks?: Record<string, Network | null> | null };
}
/** One network of a container: what was asked for, and (not named here) what Docker assigned. */
interface Network extends EndpointConfig {
  NetworkID?: string;
}
export interface EndpointConfig {
  Aliases?: string[] | null;
  IPAMConfig?: Record<string, unknown> | null;
  DriverOpts?: Record<string, string> | null;
  Links?: string[] | null;
}
export type ImageConfig = Pick<Inspect["Config"], "Env" | "Cmd" | "Entrypoint" | "Labels" | "User">;

export interface Me {
  name: string;
  /** image as started (`ghcr.io/loge-media/loge-server:0.2.0`) */
  image: string;
  imageId: string;
  /** host side of the /data mount (volume name or path), for helpers that write into it */
  dataSource?: string;
  /** set when Compose (also inside Portainer or a NAS's container app) made this container */
  compose?: Compose;
  raw: Inspect;
}

export interface Compose {
  project: string;
  service: string;
  /** the Compose file(s), as the program that ran Compose saw them: for Portainer that is a path in its own container */
  files?: string;
  /**
   * The container has another image than the one Compose made it with: an earlier release of Loge swapped it from the
   * panel, or another tool did. Compose does not know, and goes back to the image in its file as soon as it creates the
   * container anew.
   */
  swapped: boolean;
}

export function composeOf(c: Pick<Inspect, "Image" | "Config">): Compose | undefined {
  const label = (name: string) => c.Config.Labels?.[`com.docker.compose.${name}`];
  const project = label("project");
  const service = label("service");
  if (!project || !service) return undefined;
  const files = label("project.config_files");
  const image = label("image");
  // a container that follows a moving tag (`:latest`, renewed by another tool) finds the same image in the file
  const moved = !!image && image !== c.Image && /:\d+\.\d+\.\d+[^:/]*$/.test(c.Config.Image);
  return { project, service, ...(files ? { files: files.split(",").join(", ") } : {}), swapped: moved };
}

/** The controller's own container, or undefined when it runs directly on a host (development). */
export async function self(docker: Docker, dataDir: string): Promise<Me | undefined> {
  if (!existsSync("/.dockerenv")) return undefined;
  const c = await docker.call<Inspect>("GET", `/containers/${selfId()}/json`);
  const data = c.Mounts.find((m) => m.Destination.replace(/\/+$/, "") === dataDir.replace(/\/+$/, ""));
  return {
    name: c.Name.replace(/^\//, ""),
    image: c.Config.Image,
    imageId: c.Image,
    dataSource: data ? (data.Type === "volume" ? data.Name : data.Source) : undefined,
    compose: composeOf(c),
    raw: c,
  };
}

/**
 * What `c` was told to mount, with the volume at `dataDir` named. A Loge started without `-v loge-data:/data` was told
 * nothing about it (Docker made a volume because the image declares one), and with `-v /data` no name: another container
 * made from the same settings would get an empty volume of its own there.
 */
export function mountsWithData(
  c: Pick<Inspect, "HostConfig" | "Mounts">,
  dataDir: string,
): { Binds: string[] | null; Mounts: unknown[] | null } {
  const trim = (p?: string) => (p ?? "").replace(/\/+$/, "");
  const here = (p?: string) => trim(p) === trim(dataDir);
  const { Binds, Mounts } = c.HostConfig;
  const asked = { Binds: Binds ?? null, Mounts: Mounts ?? null };
  const data = c.Mounts.find((m) => here(m.Destination));
  if (data?.Type !== "volume" || !data.Name) return asked;
  const mounts = (Mounts ?? []) as { Source?: string; Target?: string }[];
  if (Binds?.some((b) => here(b.split(":")[1])) || mounts.some((m) => here(m.Target) && m.Source)) return asked;
  const others = mounts.filter((m) => !here(m.Target));
  return {
    Binds: [...(Binds ?? []).filter((b) => !here(b)), `${data.Name}:${data.Destination}`],
    Mounts: others.length ? others : null,
  };
}

/** The network a container without `--network` is created on. */
const onDefault = (mode: string) => ["", "default", "bridge"].includes(mode);
const empty = (v?: object | null) => !v || Object.keys(v).length === 0;

/**
 * The networks of `old` with what the user configured there: aliases, a fixed address, driver options, links. The one it
 * was created on comes first (when it is still connected to it). What Docker assigned is left out: the new container gets
 * its own. A container without networks of its own (`host`, `none`, `container:…`) has none.
 */
export function endpointsOf(old: Inspect): { network: string; config: EndpointConfig }[] {
  const mode = String(old.HostConfig.NetworkMode ?? "");
  if (mode === "host" || mode === "none" || mode.startsWith("container:")) return [];
  const created = ([name, n]: [string, Network | null]) =>
    name === mode || (name === "bridge" && onDefault(mode)) || (!!mode && n?.NetworkID === mode);
  const all = Object.entries(old.NetworkSettings?.Networks ?? {});
  return [...all.filter(created), ...all.filter((e) => !created(e))].map(([network, n]) => {
    // Docker refuses aliases and addresses on its default network
    if (!n || network === "bridge") return { network, config: {} };
    // before API 1.45 Docker lists the container's own short id among the aliases
    const Aliases = (n.Aliases ?? []).filter((a) => a !== old.Id.slice(0, 12));
    return {
      network,
      config: {
        ...(Aliases.length ? { Aliases } : {}),
        ...(empty(n.IPAMConfig) ? {} : { IPAMConfig: n.IPAMConfig }),
        ...(empty(n.DriverOpts) ? {} : { DriverOpts: n.DriverOpts }),
        ...(n.Links?.length ? { Links: n.Links } : {}),
      },
    };
  });
}

/**
 * Create-body for a container like `old` on another image: only what the user set beyond the old image's defaults.
 * Healthcheck is not copied: the new controller gets the HEALTHCHECK of its own image (see Dockerfile).
 * It names the first network only (Docker before API 1.44 takes no more); the caller connects the others.
 */
export function likeSpec(old: Inspect, oldImage: ImageConfig, image: string): Record<string, unknown> {
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const imgEnv = new Set(oldImage.Env ?? []);
  const imgLabels = oldImage.Labels ?? {};
  const first = endpointsOf(old)[0];
  const mode = String(old.HostConfig.NetworkMode ?? "");
  const asDefault = first?.network === "bridge" && onDefault(mode);
  return {
    Image: image,
    Env: (old.Config.Env ?? []).filter((e) => !imgEnv.has(e)),
    ...(same(old.Config.Cmd, oldImage.Cmd) ? {} : { Cmd: old.Config.Cmd }),
    ...(same(old.Config.Entrypoint, oldImage.Entrypoint) ? {} : { Entrypoint: old.Config.Entrypoint }),
    ...(old.Config.User && old.Config.User !== (oldImage.User ?? "") ? { User: old.Config.User } : {}),
    Labels: Object.fromEntries(Object.entries(old.Config.Labels ?? {}).filter(([k, v]) => imgLabels[k] !== v)),
    ExposedPorts: old.Config.ExposedPorts ?? {},
    // not where it was created by id, or on a network it has left since: that one may be gone
    HostConfig:
      !first || first.network === mode || asDefault
        ? old.HostConfig
        : { ...old.HostConfig, NetworkMode: first.network },
    ...(first && !empty(first.config)
      ? { NetworkingConfig: { EndpointsConfig: { [first.network]: first.config } } }
      : {}),
  };
}

// ------------------------------------------------------------------ release check

export interface Change {
  what: string;
  from?: string;
  to?: string;
}
export interface Release {
  version: string;
  image: string;
  changes: Change[];
  notes?: string;
}
export interface CheckResult {
  at: string;
  repo?: string;
  latest?: Release;
  error?: string;
  /** the registry's clock minus this server's; missing when no answer had a date */
  clockOffsetMs?: number;
}

/** What changes between two versions.json: images (by tag when the repository stays) and Jellyfin plugins. */
export function diffVersions(a: Versions, b: Versions): Change[] {
  const out: Change[] = [];
  const show = (x?: string, y?: string) => {
    if (!x || !y) return [x, y];
    const [rx, ry] = [parseRef(x), parseRef(y)];
    return repoOf(rx) === repoOf(ry) ? [rx.tag, ry.tag] : [x, y];
  };
  for (const k of new Set([...Object.keys(a.images), ...Object.keys(b.images)])) {
    const [x, y] = [a.images[k], b.images[k]];
    if (x === y) continue;
    const [from, to] = show(x, y);
    out.push({ what: k, from, to });
  }
  for (const k of new Set([...Object.keys(a.jellyfinPlugins ?? {}), ...Object.keys(b.jellyfinPlugins ?? {})])) {
    const [x, y] = [a.jellyfinPlugins?.[k], b.jellyfinPlugins?.[k]];
    if (x?.version !== y?.version)
      out.push({ what: `Jellyfin plugin ${(y ?? x)?.name ?? k}`, from: x?.version, to: y?.version });
  }
  return out;
}

/** versions.json inside an image, read from a created (never started) container. */
async function readVersions(docker: Docker, image: string): Promise<Versions | undefined> {
  const c = await docker.call<{ Id: string }>("POST", "/containers/create", {
    Image: image,
    Cmd: ["true"],
    Labels: { "loge.helper": "true" },
  });
  try {
    const b = await docker.readFile(c.Id, "/app/versions.json");
    return b ? (JSON.parse(b.toString("utf8")) as Versions) : undefined;
  } finally {
    await docker.remove(c.Id);
  }
}

/** Image packages on ghcr.io whose source and releases are in a GitHub repository of another name. */
const SOURCE_REPO: Record<string, string> = { "loge-media/loge-server": "loge-media/loge" };

/** The GitHub release page of `version`, for images on ghcr.io (where the package name says the repository). */
export function notesUrl(r: ImageRef, version: string): string | undefined {
  return r.registry === "ghcr.io"
    ? `https://github.com/${SOURCE_REPO[r.name] ?? r.name}/releases/tag/v${version}`
    : undefined;
}

/** Ask the registry for newer releases; a new one is pulled once and described. Kept in state for the panel. */
let checkRun: Promise<CheckResult> | undefined;
/** True while a release check runs (it may be pulling the new release). */
export const checking = () => checkRun !== undefined;

export function checkReleases(
  docker: Docker,
  dataDir: string,
  store: Store,
  log: (m: string) => void = () => {},
): Promise<CheckResult> {
  // one check at a time; a second caller gets the running one
  checkRun ??= runCheck(docker, dataDir, store, log).finally(() => {
    checkRun = undefined;
  });
  return checkRun;
}

async function runCheck(docker: Docker, dataDir: string, store: Store, log: (m: string) => void): Promise<CheckResult> {
  const at = new Date().toISOString();
  let prev: CheckResult | undefined;
  let r: CheckResult;
  let clockOffsetMs: number | undefined;
  try {
    prev = store.get<CheckResult>(CHECK_KEY);
    const me = await self(docker, dataDir);
    const name = process.env.LOGE_IMAGE ?? me?.image;
    if (!name) throw new Error("Loge does not run in a container here; update it the way you installed it");
    if (name.startsWith("sha256:")) throw new Error("Loge runs from an image without a name; set LOGE_IMAGE");
    const ref = parseRef(name);
    const repo = repoOf(ref);
    const all = await listTags(ref, await insecure(docker, ref.registry), (ms) => {
      clockOffsetMs = ms;
    });
    const tags = all.filter((t) => RELEASE.test(t));
    const newest = tags.sort(cmpVersion).pop();
    let latest: Release | undefined;
    if (newest && cmpVersion(newest, versions.loge) > 0) {
      const image = `${repo}:${newest}`;
      if (prev?.latest?.image === image) latest = prev.latest;
      else {
        log(`new release ${newest}: pull ${image}`);
        await pullOwn(docker, dataDir, image, log);
        const v = await readVersions(docker, image);
        if (!v) throw new Error(`${image} has no versions.json; not a Loge release`);
        if (v.loge !== newest) throw new Error(`${image} says it is Loge ${v.loge}`);
        latest = { version: newest, image, changes: diffVersions(versions, v), notes: notesUrl(ref, newest) };
      }
    }
    r = { at, repo, latest };
  } catch (e) {
    // keep what an earlier check found (the image is pulled already)
    const keep = prev?.latest && cmpVersion(prev.latest.version, versions.loge) > 0 ? prev.latest : undefined;
    // fetch() itself only says "fetch failed"; the reason (no such host, a certificate) is in its cause
    const { message, cause } = e as Error;
    const why = cause instanceof Error && cause.message ? `${message} (${cause.message})` : message;
    r = { at, repo: prev?.repo, latest: keep, error: why };
  }
  if (clockOffsetMs !== undefined) r.clockOffsetMs = clockOffsetMs;
  try {
    store.set(CHECK_KEY, r);
  } catch (e) {
    console.error(`update check not saved: ${(e as Error).message}`);
  }
  return r;
}

/** What the last check found. Right after an update that is the release that runs now: no longer one to offer. */
export function lastCheck(store: Store): CheckResult | undefined {
  const r = store.get<CheckResult>(CHECK_KEY);
  return r?.latest && cmpVersion(r.latest.version, versions.loge) <= 0 ? { ...r, latest: undefined } : r;
}

/** Check a minute after start and then once a day. */
export function startUpdateChecks(docker: Docker, dataDir: string, store: Store): () => void {
  const tick = () =>
    void checkReleases(docker, dataDir, store, (m) => console.log(`update: ${m}`)).then((r) => {
      if (r.error) console.log(`update check: ${r.error}`);
    });
  const first = setTimeout(tick, 60_000);
  const t = setInterval(tick, 24 * 3600_000);
  first.unref();
  t.unref();
  return () => {
    clearTimeout(first);
    clearInterval(t);
  };
}
