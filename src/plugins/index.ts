// The plugin registry: which plugins are active for a config, and everything the engine and panel collect from them.
import { caddyfile, GATEWAY_ENV, hostnames, PANEL } from "../access.ts";
import { need, type Service, vol } from "../catalog.ts";
import { type Config, downloadsAdopted, isAdopted } from "../config.ts";
import type { Ctx, Secrets } from "../ctx.ts";
import { fronted, frontServices, type LanSite, lanPort, TAILNET_PORTS, type TailnetSite } from "../front.ts";
import { audiobooks } from "./audiobooks.ts";
import { core } from "./core.ts";
import { downloads } from "./downloads.ts";
import { favourites } from "./favourites.ts";
import { player } from "./player.ts";
import { requests } from "./requests.ts";
import { streaming } from "./streaming.ts";
import { subtitles } from "./subtitles.ts";
import { tailnet } from "./tailnet.ts";
import type { Host, Job, Link, Plugin, Step, StepId } from "./types.ts";

/**
 * Built-in Caddy: in front of the services on their LAN ports (UX4: sign-in through Loge), and with an own domain also on
 * 80/443 with certificates from ACME for every active plugin's hosts plus the panel.
 */
const access: Plugin = {
  id: "access",
  kind: "base",
  title: "Front door",
  summary: "Caddy in front of the services: sign-in through Loge, certificates for an own domain",
  active: (c) => c.access.mode === "domain" || fronted(c),
  services: (c, s) => [caddy(c, s)],
};

/** `without`: host ports that something else has now; their sites stay out of the Caddyfile (src/front-door.ts). */
function caddy(c: Config, s: Secrets, without: ReadonlySet<number> = new Set()): Service {
  const allLan = frontServices(c, others(c, s)).sites;
  const allTs = tailnetSites(c, allLan);
  const lan = allLan.filter((l) => !without.has(l.port));
  const ts = allTs.filter((t) => !without.has(t.port));
  const file = caddyfile(c, siteHosts(c), lan, ts);
  const domain = c.access.mode === "domain";
  return {
    id: "caddy",
    plugin: "access",
    ports: Object.fromEntries([
      ...(domain ? [80, 443] : []).map((p) => [p, `${p}/tcp`]),
      ...lan.map((l) => [lanPort(l.port), `${l.port}/tcp`]),
      // only a program on the host itself (Tailscale Serve) reaches these
      ...ts.map((t) => [`127.0.0.1:${t.port}`, `${t.port}/tcp`]),
    ]) as Record<string, string>,
    spec: {
      image: need("caddy"),
      // The Caddyfile travels in the environment, so a change shows up in the spec hash and recreates the container;
      // certificates stay in the data volume.
      env: { CADDYFILE: file.text, ...(file.caRoot ? { ACME_CA_ROOT: file.caRoot } : {}) },
      entrypoint: ["sh", "-c"],
      cmd: [
        // with listeners for Tailscale Serve: the loge network's gateway, the one peer they believe (never empty,
        // or Caddy would not start; 127.0.0.1 never connects from outside the container)
        `${ts.length ? `g="$(ip -4 route show default 2>/dev/null | awk '{ print $3; exit }')"; export ${GATEWAY_ENV}="\${g:-127.0.0.1}"; ` : ""}printf "%s" "$CADDYFILE" > /etc/caddy/Caddyfile && { [ -z "$ACME_CA_ROOT" ] || printf "%s" "$ACME_CA_ROOT" > /etc/caddy/ca-root.pem; } && exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile`,
      ],
      mounts: [`${vol("caddy", "data")}:/data`, `${vol("caddy")}:/config`],
    },
    front: {
      sites: Object.fromEntries([...allLan, ...allTs].map((x) => [x.port, x.service])),
      without: (ports) => caddy(c, s, ports),
    },
  };
}

/**
 * What Caddy serves for Tailscale Serve in access mode "tailscale": the fronted services that have a name on the
 * tailnet, and the panel. Serve's entries point at these listeners (src/plugins/tailnet.ts).
 */
export function tailnetSites(c: Config, lan: LanSite[]): TailnetSite[] {
  if (c.access.mode !== "tailscale") return [];
  const out: TailnetSite[] = [];
  for (const h of pluginHosts(c)) {
    const l = lan.find((x) => x.service === h.service);
    const port = TAILNET_PORTS[h.key as keyof typeof TAILNET_PORTS];
    if (l && port) out.push({ service: l.service, port, target: l.target, gate: l.gate });
  }
  return [...out, { service: "panel", port: TAILNET_PORTS.panel, target: PANEL }];
}

/** In this order: services are created, wiring steps run and Caddy lists the hosts in it. */
export const PLUGINS: Plugin[] = [
  core,
  downloads,
  streaming,
  requests,
  // after requests, so its step runs once Seerr's key exists
  player,
  subtitles,
  audiobooks,
  favourites,
  access,
  tailnet,
];

export const activePlugins = (c: Config): Plugin[] =>
  PLUGINS.filter((p) => (p.active ? p.active(c) : c.plugins.includes(p.id as Config["plugins"][number])));

/**
 * Plugins whose containers Loge does not create with an adopted stack (UX5): the download side is the user's as a whole,
 * and Bazarr would need the same media paths as the user's Sonarr/Radarr.
 */
const ownedByUser = (c: Config) => new Set(downloadsAdopted(c) ? ["downloads", "subtitles"] : []);

/** The containers Loge creates for the active plugins except Caddy, as the plugins describe them, without adopted ones. */
const others = (c: Config, s: Secrets): Service[] => {
  const skip = ownedByUser(c);
  return activePlugins(c)
    .filter((p) => p !== access && !skip.has(p.id))
    .flatMap((p) => p.services(c, s))
    .filter((svc) => !isAdopted(c, svc.id));
};

/**
 * All containers Loge creates; the fronted ones leave their host port to Caddy (src/front.ts). No Caddy when it would
 * have nothing to serve (LAN mode with every fronted service adopted).
 */
export function services(c: Config, s: Secrets): Service[] {
  const { services: list, sites } = frontServices(c, others(c, s));
  // in mode "tailscale" Caddy always has the panel's listener for Serve
  const withCaddy =
    access.active?.(c) && (c.access.mode === "domain" || c.access.mode === "tailscale" || sites.length > 0);
  return withCaddy ? [...list, ...access.services(c, s)] : list;
}

/**
 * The only wiring steps that run on an adopted service; everything else there (logins, root folders, naming, download
 * clients, libraries of the user's, transcoding) stays as the user set it up.
 */
const ON_ADOPTED: Record<string, readonly StepId[]> = {
  jellyfin: [
    "apiKey",
    "logeUser",
    // only for the account Loge added itself (src/wire/jellyfin-users.ts `subtitleMode`)
    "subtitleMode",
    // adds accounts of Loge's own and touches no other (src/wire/household.ts)
    "householdProfiles",
    // for these accounts of Loge's own (src/wire/audio-language.ts)
    "audioLanguage",
    "disablePluginUpdates",
    "libraries",
    "gelatoPlugin",
    "gelatoConfig",
  ],
  prowlarr: ["indexers"],
  // a Radarr/Sonarr server entry where the user's Seerr has none for the one Loge uses (src/wire/seerr.ts `adopted`)
  seerr: ["requestServers"],
  // the connection to Sonarr/Radarr where the user's Bazarr has none (src/wire/bazarr.ts `adopted`)
  bazarr: ["subtitleConnection"],
};
const runsOn = (c: Config, s: Step) =>
  !isAdopted(c, s.service) ||
  (!!ON_ADOPTED[s.service]?.includes(s.id) &&
    // only needed so Gelato is not updated behind Loge's back
    (s.id !== "disablePluginUpdates" || c.plugins.includes("streaming")));

const resolve = <T>(c: Config, x: T[] | ((c: Config) => T[]) | undefined): T[] =>
  typeof x === "function" ? x(c) : (x ?? []);
export const steps = (c: Config): Step[] =>
  activePlugins(c)
    .flatMap((p) => resolve(c, p.steps))
    .filter((s) => runsOn(c, s));
// first-imports scans the user's libraries on the user's own *arr apps' files, download-health reads their health list
// and disks: not Loge's business with an adopted stack
const NOT_ON_ADOPTED = ["first-imports", "download-health"];
export const jobs = (c: Config): Job[] =>
  activePlugins(c)
    .flatMap((p) => resolve(c, p.jobs))
    .filter((j) => !(downloadsAdopted(c) && NOT_ON_ADOPTED.includes(j.id)));
export const links = (c: Config): Link[] => activePlugins(c).flatMap((p) => p.links ?? []);

/**
 * What Loge publishes under a name of its own (own domain, tailnet). The user's own Seerr keeps the address it has: Loge
 * puts neither its Caddy nor Tailscale in front of it.
 */
export const pluginHosts = (c: Config): Host[] =>
  activePlugins(c)
    .flatMap((p) => p.hosts ?? [])
    .filter((h) => !(h.service === "seerr" && isAdopted(c, "seerr")));

/** Host names below the user's domain (empty without one). */
export const siteHosts = (c: Config) => hostnames(c, pluginHosts(c));

export async function preseed(ctx: Ctx, svc: Service, id: string): Promise<void> {
  await PLUGINS.find((p) => p.id === svc.plugin)?.preseed?.(ctx, svc, id);
}
