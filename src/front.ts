// UX4: Caddy in front of the services on their usual LAN ports, so opening one from the panel signs the user in.
// - *arr apps (Sonarr, Radarr, Prowlarr, Bazarr): Caddy asks the panel (forward_auth) for a Loge session on every request.
//   Their own login stays on behind it (#27): Caddy only guards the host ports, and without the apps' own login every
//   container on the loge network could open them and read their API keys. So that nobody has to type a second login,
//   the sign-in page at /.loge/ on their origin signs the browser in to the app (the panel logs in with the services'
//   login and passes the app's cookie on), and Caddy sends a browser that lands on the app's own login page there.
// - Jellyfin and Seerr keep their own logins (TV and phone apps use them); Caddy adds the same sign-in page on their
//   origin, where the panel hands the browser a session made through Jellyfin Quick Connect.
// - rdt-client, qBittorrent, AIOStreams and Audiobookshelf keep their own login and get nothing from Loge; Caddy is in
//   front of them only so that the panel's session cookie never reaches them (#26). Browsers send a cookie to every port
//   of a host, so a service that publishes its own port would get the Loge session with every request.
// Not in "proxy" access mode: there the user's own proxy is in front, and everything stays as it was.
import type { Service } from "./catalog.ts";
import type { Config } from "./config.ts";

/**
 * - session: Caddy asks the panel for a Loge session (the *arr apps)
 * - signin: the sign-in page at /.loge/ on the service's origin (Jellyfin, Seerr)
 * - pass: nothing but keeping the panel's cookies away
 * - player: Loge's player (B2.3): no /.loge/ and no panel session on its origin, its own cookies reach it and no other
 *   service, and its internal paths answer 404 (docs/player.md §0.3 D3, D4, D6)
 */
export type Gate = "session" | "signin" | "pass" | "player";

/** Services Caddy fronts, and how it lets a request through. */
export const FRONT: Record<string, Gate> = {
  jellyfin: "signin",
  seerr: "signin",
  prowlarr: "session",
  sonarr: "session",
  radarr: "session",
  bazarr: "session",
  rdtclient: "pass",
  qbittorrent: "pass",
  aiostreams: "pass",
  audiobookshelf: "pass",
  player: "player",
};

/** Whether the panel's "Open" signs the user in to this service on the way (not for the pass-through ones). */
export const opens = (id: string): boolean => FRONT[id] === "session" || FRONT[id] === "signin";

/** Path prefix on a service's origin that Caddy hands to the panel (the sign-in page). */
export const SIGNIN_PREFIX = "/.loge";

/** Whether Loge's Caddy fronts the services (every access mode except an existing proxy). */
export const fronted = (c: Config): boolean => c.access.mode !== "proxy";

/** Whether Caddy checks the Loge session in front of this service (its own login is on as well). */
export const sessionGated = (c: Config, id: string): boolean => fronted(c) && FRONT[id] === "session";

/**
 * Caddy's listeners for Tailscale Serve (access mode "tailscale"), one per name Loge publishes on the tailnet. They are
 * published on the host's loopback only, so nothing but a program on the host itself reaches them, and Serve is told to
 * send its visitors there. Only on these listeners Caddy believes the `X-Forwarded-For` and `Tailscale-User-*` headers of
 * a request (they are Serve's); every other listener ignores what a client sends in them.
 */
export const TAILNET_PORTS = { jellyfin: 48096, seerr: 45055, audiobooks: 43378, panel: 48080, player: 48090 } as const;

export interface TailnetSite {
  /** the service id, or "panel" */
  service: string;
  /** the listener: Caddy's port, published as 127.0.0.1:<port> */
  port: number;
  target: string;
  gate?: Gate;
}

/**
 * A LAN port as Caddy publishes it: on every IPv4 address of the host, never on IPv6. Docker's networks have no IPv6
 * unless somebody turns it on, and Docker then passes an IPv6 visitor on with an address of its own, which looks like
 * the home network wherever the visitor is. The apps, the search in the home network and Tailscale Serve use IPv4.
 */
export const lanPort = (port: number) => `0.0.0.0:${port}`;

export interface LanSite {
  service: string;
  /** the host port the service had before; Caddy listens on it now (bookmarks keep working) */
  port: number;
  /** service:port on the loge network */
  target: string;
  gate: Gate;
}

/**
 * Take the host ports of the fronted services away from their containers and give them to Caddy. The service keeps the
 * port as `lanPort`, so the panel can still link to it.
 */
export function frontServices(c: Config, list: Service[]): { services: Service[]; sites: LanSite[] } {
  if (!fronted(c)) return { services: list, sites: [] };
  const sites: LanSite[] = [];
  const services = list.map((s) => {
    const gate = FRONT[s.id];
    if (!gate || !s.hostPort || !s.port) return s;
    sites.push({ service: s.id, port: s.hostPort, target: `${s.id}:${s.port}`, gate });
    const { hostPort: _, ...rest } = s;
    return { ...rest, lanPort: s.hostPort };
  });
  return { services, sites };
}
