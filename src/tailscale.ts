// Access through Tailscale (UX3). When the host runs Tailscale, its daemon publishes Jellyfin, Seerr, Audiobookshelf and
// the panel on the machine's MagicDNS name with HTTPS ("Tailscale Serve"): tailscaled terminates TLS with its own Let's
// Encrypt certificate (fetched and renewed by tailscaled), listens on the tailnet only and proxies to the services' host
// ports on 127.0.0.1. Loge talks to tailscaled's LocalAPI through its unix socket, which a short-lived helper container
// (Loge's own image) mounts read-only, so the controller needs no extra mount. Loge changes only the Serve entries it
// wrote itself (state.json "tailscale.serve"); the rest of the host's Tailscale config stays as it is.
import { randomBytes, X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import * as http from "node:http";
import { basename, dirname } from "node:path";
import { PANEL_PORT } from "./access.ts";
import { type Docker, DockerError, demux } from "./docker.ts";
import { helperLabels } from "./helpers.ts";
import { selfId } from "./reconcile.ts";

export const DEFAULT_SOCKET = "/run/tailscale/tailscaled.sock";
/** state.json: the Serve entries Loge wrote, so it removes only those again */
export const OWNED_KEY = "tailscale.serve";
/** state.json: the panel's target as the panel container last saw it (a CLI apply runs without its port binding) */
export const PANEL_KEY = "tailscale.panel";

// ------------------------------------------------------------------ LocalAPI over the socket

export interface LocalReq {
  method: "GET" | "POST";
  path: string;
  body?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}
export interface LocalRes {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}
export type LocalApi = (req: LocalReq) => Promise<LocalRes>;

/** No tailscaled behind this socket (not installed, not running, or the path is wrong). */
export class NoTailscale extends Error {}

/**
 * One HTTP request over a unix socket. Self-contained (no imports, nothing from the module scope): its source text also
 * runs in the helper container through `node -e`.
 */
export function socketRequest(h: typeof http, socketPath: string, req: LocalReq): Promise<LocalRes> {
  return new Promise((resolve, reject) => {
    const r = h.request(
      {
        socketPath,
        method: req.method,
        path: req.path,
        // tailscaled refuses LocalAPI requests with another Host (DNS rebinding protection)
        headers: { Host: "local-tailscaled.sock", ...req.headers },
        timeout: req.timeoutMs ?? 20_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    r.on("timeout", () => r.destroy(new Error("tailscaled did not answer in time")));
    r.on("error", reject);
    r.end(req.body);
  });
}

/** The script the helper runs: the request from LOGE_REQ, the answer as JSON on stdout. */
export const HELPER_SCRIPT = `(${socketRequest.toString()})(require("node:http"), process.env.LOGE_SOCKET, JSON.parse(process.env.LOGE_REQ)).then((r) => process.stdout.write(JSON.stringify(r)), (e) => { process.stderr.write(String((e && (e.code || e.message)) || e)); process.exit(1); });`;

/** A socket error as a sentence; a missing or dead socket is NoTailscale. */
function socketError(socket: string, what: string): Error {
  if (/ENOENT/.test(what)) return new NoTailscale(`no Tailscale socket at ${socket}`);
  if (/ECONNREFUSED/.test(what))
    return new NoTailscale(`tailscaled is not running (socket ${socket} refuses connections)`);
  if (/EACCES/.test(what)) return new Error(`no permission to use the Tailscale socket ${socket}`);
  return new Error(`Tailscale socket ${socket}: ${what}`);
}

/** Straight to the socket: the controller runs on the host itself (development) or has the socket mounted. */
export function directApi(socket: string): LocalApi {
  return (req) =>
    socketRequest(http, socket, req).catch((e: NodeJS.ErrnoException) => {
      throw socketError(socket, e.code ?? e.message);
    });
}

/**
 * Through a short-lived helper from Loge's own image that mounts the socket's folder read-only. A bind *mount* (not a
 * bind) makes Docker refuse a missing folder instead of creating it on the host.
 */
export function helperApi(docker: Docker, image: string, socket: string): LocalApi {
  return async (req) => {
    const timeoutMs = (req.timeoutMs ?? 20_000) + 15_000;
    let id: string;
    try {
      ({ Id: id } = await docker.call<{ Id: string }>(
        "POST",
        `/containers/create?name=loge-helper-ts-${randomBytes(4).toString("hex")}`,
        {
          Image: image,
          Entrypoint: ["node", "-e", HELPER_SCRIPT],
          Cmd: [],
          Env: [`LOGE_SOCKET=/ts/${basename(socket)}`, `LOGE_REQ=${JSON.stringify(req)}`],
          Labels: helperLabels(timeoutMs),
          HostConfig: {
            NetworkMode: "none",
            Mounts: [{ Type: "bind", Source: dirname(socket), Target: "/ts", ReadOnly: true }],
          },
        },
      ));
    } catch (e) {
      if (e instanceof DockerError && /bind source path does not exist|no such file or directory/i.test(e.message))
        throw new NoTailscale(`no Tailscale socket at ${socket}`);
      throw e;
    }
    try {
      await docker.start(id);
      const timer = setTimeout(() => void docker.raw("POST", `/containers/${id}/kill`).catch(() => {}), timeoutMs);
      const wait = await docker.wait(id, timeoutMs).finally(() => clearTimeout(timer));
      const out = demux((await docker.raw("GET", `/containers/${id}/logs?stdout=1`)).body);
      if (wait.StatusCode !== 0) {
        const err = demux((await docker.raw("GET", `/containers/${id}/logs?stderr=1`)).body).trim();
        throw socketError(socket, err || `helper exit code ${wait.StatusCode}`);
      }
      return JSON.parse(out) as LocalRes;
    } finally {
      await docker.remove(id).catch(() => {});
    }
  };
}

interface SelfInspect {
  Image: string;
  NetworkSettings?: { Ports?: Record<string, { HostIp: string; HostPort: string }[] | null> };
}

/** The controller's own container: its image (for the helper) and where the host publishes the panel. */
export async function selfContainer(docker: Docker): Promise<{ image: string; panel?: string } | undefined> {
  if (!existsSync("/.dockerenv")) return undefined;
  const c = await docker.call<SelfInspect>("GET", `/containers/${selfId()}/json`);
  return { image: c.Image, panel: panelTarget(c.NetworkSettings?.Ports?.[`${PANEL_PORT}/tcp`]) };
}

/** The binding of a published port that names a host port; Docker lists one per address family. */
export const publishedAt = <B extends { HostPort?: string }>(bindings: B[] | null | undefined): B | undefined =>
  bindings?.find((x) => x.HostPort);

/** Where tailscaled (on the host) reaches the panel: its host port on loopback, or the one address it is bound to. */
export function panelTarget(bindings: { HostIp: string; HostPort: string }[] | null | undefined): string | undefined {
  const b = publishedAt(bindings);
  if (!b) return undefined;
  const ip = ["", "0.0.0.0", "::"].includes(b.HostIp) ? "127.0.0.1" : b.HostIp;
  return `http://${ip.includes(":") ? `[${ip}]` : ip}:${b.HostPort}`;
}

/** The LocalAPI through whatever way works where the controller runs. */
export async function localApi(docker: Docker, socket: string): Promise<LocalApi> {
  const me = await selfContainer(docker);
  return me ? helperApi(docker, me.image, socket) : directApi(socket);
}

// ------------------------------------------------------------------ status: is it usable?

export interface Status {
  BackendState?: string;
  Version?: string;
  Self?: { DNSName?: string; HostName?: string; TailscaleIPs?: string[] | null };
  CertDomains?: string[] | null;
  MagicDNSSuffix?: string;
  CurrentTailnet?: { Name?: string; MagicDNSSuffix?: string; MagicDNSEnabled?: boolean } | null;
}

export type Usable = { ok: true; name: string; tailnet?: string; version?: string } | { ok: false; reason: string };

const ADMIN_DNS = "https://login.tailscale.com/admin/dns";

/** What the LocalAPI status says about publishing with HTTPS on the MagicDNS name. */
export function readStatus(st: Status): Usable {
  const state = st.BackendState ?? "unknown";
  if (state === "NeedsLogin" || state === "NeedsMachineAuth")
    return {
      ok: false,
      reason: `Tailscale on this host is not logged in (${state}). Run "sudo tailscale up" on the host, then check again.`,
    };
  if (state !== "Running")
    return {
      ok: false,
      reason: `Tailscale on this host is not running (${state}). Run "sudo tailscale up" on the host, then check again.`,
    };
  const name = (st.Self?.DNSName ?? "").replace(/\.$/, "");
  if (st.CurrentTailnet?.MagicDNSEnabled === false || !name)
    return {
      ok: false,
      reason: `MagicDNS is off in your tailnet. Turn it on in the Tailscale admin console (${ADMIN_DNS}), then check again.`,
    };
  const certs = st.CertDomains ?? [];
  if (!certs.includes(name))
    return {
      ok: false,
      reason: `HTTPS certificates are off in your tailnet. Turn on "HTTPS Certificates" in the Tailscale admin console (${ADMIN_DNS}), then check again.`,
    };
  return { ok: true, name, tailnet: st.CurrentTailnet?.Name, version: st.Version };
}

export async function status(api: LocalApi): Promise<Status> {
  const r = await api({ method: "GET", path: "/localapi/v0/status?peers=false" });
  if (r.status !== 200) throw new Error(`Tailscale status: ${r.status} ${r.body.trim().slice(0, 200)}`);
  return JSON.parse(r.body) as Status;
}

// ------------------------------------------------------------------ finding it

export type Detection = {
  /** a Tailscale was seen at all (the panel offers the mode only then) */
  found: boolean;
  /** usable: running, MagicDNS and HTTPS certificates on */
  ok: boolean;
  reason?: string;
  name?: string;
  /** host path of the socket that works */
  socket?: string;
  /** "host" or "container <name>" */
  via?: string;
};

interface Inspect {
  Name: string;
  Config: { Env?: string[] | null };
  HostConfig: { NetworkMode?: string };
  Mounts: { Type: string; Source: string; Destination: string }[];
}

/**
 * A Tailscale container on this Docker host (the official image) and whether Loge can use it: only with host networking
 * (tailscaled must reach the services' host ports on 127.0.0.1) and with its socket folder bind-mounted from the host.
 */
export async function sidecar(docker: Docker): Promise<{ name: string; socket?: string; reason?: string } | undefined> {
  const all = await docker.listContainers();
  const ts = all.find((c) => /(^|\/)tailscale\/tailscale(:|@|$)/.test(c.Image) && c.State === "running");
  if (!ts) return undefined;
  const c = await docker.call<Inspect>("GET", `/containers/${ts.Id}/json`);
  const name = c.Name.replace(/^\//, "");
  const env = Object.fromEntries(
    (c.Config.Env ?? []).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]),
  );
  const inside = env.TS_SOCKET || "/tmp/tailscaled.sock";
  const how = `Run it with --network host, TS_SOCKET=/var/run/tailscale/tailscaled.sock and -v /var/run/tailscale:/var/run/tailscale, or install Tailscale on the host.`;
  if (c.HostConfig.NetworkMode !== "host")
    return {
      name,
      reason: `Tailscale runs in the container "${name}" with its own network, so it cannot reach Loge's services. ${how}`,
    };
  const m = c.Mounts.find((x) => x.Type === "bind" && x.Destination.replace(/\/+$/, "") === dirname(inside));
  if (!m)
    return {
      name,
      reason: `Tailscale runs in the container "${name}", but its socket is not in a folder from the host. ${how}`,
    };
  return { name, socket: `${m.Source.replace(/\/+$/, "")}/${basename(inside)}` };
}

/** Look for a usable Tailscale: the configured (or default) socket on the host first, then a Tailscale container. */
export async function detect(
  docker: Docker,
  socket = DEFAULT_SOCKET,
  apiFor: (socket: string) => Promise<LocalApi> = (s) => localApi(docker, s),
): Promise<Detection> {
  const tryAt = async (s: string, via: string): Promise<Detection | undefined> => {
    try {
      const u = readStatus(await status(await apiFor(s)));
      return u.ok
        ? { found: true, ok: true, name: u.name, socket: s, via }
        : { found: true, ok: false, reason: u.reason, socket: s, via };
    } catch (e) {
      if (e instanceof NoTailscale) return undefined;
      return { found: true, ok: false, reason: (e as Error).message, socket: s, via };
    }
  };
  const host = await tryAt(socket, "host");
  if (host) return host;
  const side = await sidecar(docker).catch(() => undefined);
  if (side?.socket) {
    const r = await tryAt(side.socket, `container ${side.name}`);
    if (r) return r;
  }
  if (side)
    return {
      found: true,
      ok: false,
      reason: side.reason ?? `Tailscale in the container "${side.name}" does not answer.`,
      via: `container ${side.name}`,
    };
  return { found: false, ok: false, reason: "no Tailscale on this host" };
}

// ------------------------------------------------------------------ Serve config

export type TsKey = "jellyfin" | "seerr" | "audiobooks" | "panel" | "player";

/** One service on the tailnet name: https://<name>:<port> → target. */
export interface Entry {
  key: TsKey;
  title: string;
  port: number;
  target: string;
}

/** The Serve entries Loge wrote: tailnet name and port → target. */
export interface Owned {
  name: string;
  entries: Record<string, string>;
  /** the LocalAPI socket the entries were written through (state from older releases has none) */
  socket?: string;
}

interface TcpHandler {
  HTTPS?: boolean;
  HTTP?: boolean;
  TCPForward?: string;
  TerminateTLS?: string;
}
/** tailscaled's ipn.ServeConfig, as far as Loge reads it; every other field is kept as it is. */
export interface ServeConfig {
  TCP?: Record<string, TcpHandler>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string; Path?: string; Text?: string }> }>;
  [other: string]: unknown;
}

const web = (target: string) => ({ Handlers: { "/": { Proxy: target } } });
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
export const urlOf = (name: string, port: number) => `https://${name}${port === 443 ? "" : `:${port}`}`;

export interface Plan {
  next: ServeConfig;
  added: string[];
  removed: string[];
  conflicts: string[];
  owned: Owned | undefined;
}

/**
 * The host's Serve config with Loge's entries in it: entries Loge wrote before and no longer wants (another target, a
 * switched-off service, a renamed machine) go, if they are still as Loge wrote them; wanted ones are added unless the
 * port already serves something else (a conflict, left alone). Ports in `keep` stay as they are (the panel's target is
 * unknown to a CLI run).
 */
export function plan(cur: ServeConfig | null, name: string, want: Entry[], owned?: Owned, keep: number[] = []): Plan {
  const next: ServeConfig = structuredClone(cur ?? {});
  const tcp: Record<string, TcpHandler> = { ...(next.TCP ?? {}) };
  const webs = { ...(next.Web ?? {}) };
  const added: string[] = [];
  const removed: string[] = [];
  const conflicts: string[] = [];
  const mine = owned?.entries ?? {};
  const kept = (p: string) => owned?.name === name && keep.includes(Number(p));

  for (const [p, target] of Object.entries(mine)) {
    const wanted = owned?.name === name && want.some((e) => String(e.port) === p && e.target === target);
    if (wanted || kept(p)) continue;
    const key = `${owned?.name}:${p}`;
    if (same(webs[key], web(target))) {
      delete webs[key];
      removed.push(`${urlOf(owned?.name ?? name, Number(p))} → ${target}`);
    }
    if (!Object.keys(webs).some((k) => k.endsWith(`:${p}`)) && same(tcp[p], { HTTPS: true })) delete tcp[p];
  }

  const entries: Record<string, string> = Object.fromEntries(Object.entries(mine).filter(([p]) => kept(p)));
  for (const e of want) {
    const p = String(e.port);
    const key = `${name}:${p}`;
    const ours = same(webs[key], web(e.target));
    if (ours && same(tcp[p], { HTTPS: true })) {
      entries[p] = e.target;
      continue;
    }
    const others = Object.keys(webs).filter((k) => k.endsWith(`:${p}`) && !(k === key && ours));
    if (others.length || (tcp[p] && !same(tcp[p], { HTTPS: true }))) {
      const what = others.length
        ? others.map((k) => urlOf(k.slice(0, k.lastIndexOf(":")), e.port)).join(", ")
        : "a TCP forward";
      conflicts.push(
        `${e.title}: port ${p} on Tailscale is already used by your own Serve config (${what}); pick another port`,
      );
      continue;
    }
    tcp[p] = { HTTPS: true };
    webs[key] = web(e.target);
    entries[p] = e.target;
    added.push(`${urlOf(name, e.port)} → ${e.target}`);
  }

  if (Object.keys(tcp).length || next.TCP) next.TCP = tcp;
  if (Object.keys(webs).length || next.Web) next.Web = webs;
  return { next, added, removed, conflicts, owned: Object.keys(entries).length ? { name, entries } : undefined };
}

const header = (h: LocalRes["headers"], k: string) => {
  const v = Object.entries(h).find(([x]) => x.toLowerCase() === k)?.[1];
  return Array.isArray(v) ? v[0] : v;
};

export async function serveConfig(api: LocalApi): Promise<{ config: ServeConfig | null; etag?: string }> {
  const r = await api({ method: "GET", path: "/localapi/v0/serve-config" });
  if (r.status === 404) throw new Error("Tailscale on this host is too old for Serve; update it");
  if (r.status !== 200) throw new Error(`Tailscale Serve config: ${r.status} ${r.body.trim().slice(0, 200)}`);
  return { config: r.body.trim() ? (JSON.parse(r.body) as ServeConfig | null) : null, etag: header(r.headers, "etag") };
}

/** Read, merge, write back (If-Match, so a change made meanwhile is not overwritten: read and merge again). */
export async function publish(
  api: LocalApi,
  name: string,
  want: Entry[],
  owned?: Owned,
  keep: number[] = [],
): Promise<Plan> {
  for (let attempt = 0; ; attempt++) {
    const cur = await serveConfig(api);
    const p = plan(cur.config, name, want, owned, keep);
    if (!p.added.length && !p.removed.length) return p;
    const w = await api({
      method: "POST",
      path: "/localapi/v0/serve-config",
      body: JSON.stringify(p.next),
      headers: { "Content-Type": "application/json", ...(cur.etag ? { "If-Match": cur.etag } : {}) },
    });
    if (w.status === 412 && attempt < 2) continue;
    if (w.status === 403)
      throw new Error(
        "Tailscale refused the change (no permission): Loge's helper must run as root on the host, which rootless Docker or user namespaces prevent",
      );
    if (w.status < 200 || w.status > 299)
      throw new Error(`Tailscale refused the Serve config: ${w.status} ${w.body.trim().slice(0, 300)}`);
    return p;
  }
}

/** Ask tailscaled for the name's certificate (it fetches or renews it now if needed); returns its end date. */
export async function certificate(api: LocalApi, name: string): Promise<Date> {
  const r = await api({
    method: "GET",
    path: `/localapi/v0/cert/${encodeURIComponent(name)}?type=cert`,
    timeoutMs: 120_000,
  });
  if (r.status !== 200) throw new Error(`no HTTPS certificate for ${name}: ${r.body.trim().slice(0, 300) || r.status}`);
  return new Date(new X509Certificate(r.body).validTo);
}
