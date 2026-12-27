// Access mode "tailscale": the host's Tailscale publishes the services on its MagicDNS name (see src/tailscale.ts).
// No container of its own; one step per run. After a switch to another mode (access.tailscale is kept for that), one
// step takes Loge's entries out of Tailscale Serve again; without the settings, releaseServe() does before the run.
import { PANEL_PORT } from "../access.ts";
import type { Service } from "../catalog.ts";
import { type Config, tailnetPorts } from "../config.ts";
import { type Ctx, done, type Outcome, ok, type StepResult } from "../ctx.ts";
import { TAILNET_PORTS } from "../front.ts";
import { leftOut } from "../front-door.ts";
import {
  certificate,
  DEFAULT_SOCKET,
  type Entry,
  type LocalApi,
  localApi,
  NoTailscale,
  OWNED_KEY,
  type Owned,
  publish,
  readStatus,
  selfContainer,
  status,
  type TsKey,
  urlOf,
} from "../tailscale.ts";
import type { Host, Plugin } from "./types.ts";

/** What each published site is called, on the Access page and on the tailnet. */
export const TITLES: Record<TsKey, string> = {
  jellyfin: "Jellyfin",
  seerr: "Requests (Seerr)",
  audiobooks: "Audiobookshelf",
  panel: "Loge panel",
  player: "Loge player",
};

/**
 * What goes on the tailnet: every active plugin's site and the panel. A service behind Loge's Caddy is reached through
 * Caddy's listener for Serve (TAILNET_PORTS, on the host's loopback only), where Serve's word about the visitor counts;
 * one with a host port of its own (access mode "tailscale" always has Caddy, so only in tests) on that port.
 */
export function entries(c: Config, hosts: Host[], svcs: Service[], panel: string | undefined): Entry[] {
  if (!c.access.tailscale) return [];
  const ports = tailnetPorts(c);
  const out: Entry[] = [];
  for (const h of hosts) {
    const s = svcs.find((x) => x.id === h.service);
    if (!(h.key in ports)) continue;
    const key = h.key as TsKey;
    const port = s?.lanPort ? TAILNET_PORTS[key] : (s?.hostPort ?? s?.port);
    const at = ports[key];
    if (!port || !at) continue;
    out.push({ key, title: TITLES[key], port: at, target: `http://127.0.0.1:${port}` });
  }
  if (panel && ports.panel) out.push({ key: "panel", title: TITLES.panel, port: ports.panel, target: panel });
  return out;
}

/** Tailnet URL per service id (and "panel") for the entries Loge owns. */
export function tailnetUrls(c: Config, hosts: Host[], owned: Owned | undefined): Record<string, string> {
  const ports = tailnetPorts(c);
  if (c.access.mode !== "tailscale" || !c.access.tailscale || !owned) return {};
  const out: Record<string, string> = {};
  for (const [service, key] of [...hosts.map((h) => [h.service, h.key] as const), ["panel", "panel"] as const]) {
    const port = ports[key];
    if (port && owned.entries[String(port)]) out[service] = urlOf(owned.name, port);
  }
  return out;
}

/**
 * Where Serve finds the panel: in a container (the README way, also a CLI `loge apply`) through Caddy's listener for
 * Serve, which hands the panel the visitor's tailnet address; outside one (development) on the panel's own port.
 */
export const servePanelTarget = (me: unknown): string => `http://127.0.0.1:${me ? TAILNET_PORTS.panel : PANEL_PORT}`;

/** The plugin runs while the mode or its settings are there (the settings stay after a switch to another mode). */
const active = (c: Config) => c.access.mode === "tailscale" || !!c.access.tailscale;

const socketOf = (c: Config) => c.access.tailscale?.socket ?? DEFAULT_SOCKET;

/** The LocalAPI plus the name to publish on; throws the sentence the panel shows when Tailscale is not usable. */
async function usable(api: LocalApi): Promise<string> {
  const u = readStatus(await status(api));
  if (!u.ok) throw new Error(u.reason);
  return u.name;
}

async function serveStep(ctx: Ctx): Promise<Outcome> {
  const c = ctx.config;
  const { pluginHosts, services } = await import("./index.ts");
  const panel = servePanelTarget(await selfContainer(ctx.docker));
  const api = await localApi(ctx.docker, socketOf(c));
  let name: string;
  try {
    name = await usable(api);
  } catch (e) {
    if (e instanceof NoTailscale) throw new Error(`${e.message}; is Tailscale installed and running on this host?`);
    throw e;
  }
  const hosts = pluginHosts(c);
  // never to a port the front door could not have: whatever answers there is not Loge's
  const taken = leftOut(ctx.store).map((port) => `http://127.0.0.1:${port}`);
  const want = entries(c, hosts, services(c, ctx.secrets), panel).filter((e) => !taken.includes(e.target));
  const p = await publish(api, name, want, ctx.store.get<Owned>(OWNED_KEY));
  ctx.store.set(OWNED_KEY, p.owned && { ...p.owned, socket: socketOf(c) });
  if (p.conflicts.length) throw new Error(p.conflicts.join("; "));
  // tailscaled fetches the certificate on the first visit otherwise (slow, and a problem would show only then)
  const until = await certificate(api, name);
  const cert = `certificate valid until ${until.toISOString().slice(0, 10)}, renewed by Tailscale`;
  if (p.added.length || p.removed.length)
    return done([...p.added.map((x) => `added ${x}`), ...p.removed.map((x) => `removed ${x}`), cert].join("; "));
  return ok(`${want.map((e) => urlOf(name, e.port)).join(", ")}; ${cert}`);
}

/** Take Loge's entries out of Serve, through the socket they were written through when loge.yaml names none. */
async function removeServe(docker: Ctx["docker"], store: Ctx["store"], c: Config): Promise<Outcome> {
  const owned = store.get<Owned>(OWNED_KEY);
  if (!owned) return ok("nothing of Loge's in Tailscale Serve");
  const socket = c.access.tailscale?.socket ?? owned.socket ?? DEFAULT_SOCKET;
  let p: Awaited<ReturnType<typeof publish>>;
  try {
    p = await publish(await localApi(docker, socket), owned.name, [], owned);
  } catch (e) {
    if (!(e instanceof NoTailscale)) throw e;
    store.set(OWNED_KEY, undefined);
    return ok(`Tailscale is gone (${e.message}); nothing to remove`);
  }
  store.set(OWNED_KEY, undefined);
  return p.removed.length
    ? done(p.removed.map((x) => `removed ${x}`).join("; "))
    : ok("Loge's entries were already gone");
}

const removeStep = (ctx: Ctx) => removeServe(ctx.docker, ctx.store, ctx.config);

/**
 * Before a run: Loge's Serve entries when the tailnet plugin is no longer active (the tailscale section was deleted
 * from loge.yaml by hand, or an import brought one without it), which its own step would never remove. Nothing, and no
 * result line, when state.json has no entries or the plugin still runs its own step.
 */
export async function releaseServe(docker: Ctx["docker"], store: Ctx["store"], c: Config): Promise<StepResult[]> {
  if (active(c) || !store.get<Owned>(OWNED_KEY)) return [];
  const step = "remove serve entries";
  try {
    return [{ service: "tailscale", step, ...(await removeServe(docker, store, c)) }];
  } catch (e) {
    return [{ service: "tailscale", step, status: "failed", detail: (e as Error).message }];
  }
}

export const tailnet: Plugin = {
  id: "tailnet",
  kind: "base",
  title: "Tailscale",
  summary: "Tailscale on the host publishes the services on its tailnet name with HTTPS",
  active,
  services: () => [],
  steps: (c) =>
    c.access.mode === "tailscale"
      ? [{ service: "tailscale", id: "serve", step: "serve", needs: [], run: serveStep }]
      : [{ service: "tailscale", id: "removeServe", step: "remove serve entries", needs: [], run: removeStep }],
};
