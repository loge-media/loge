// Where somebody watches: in Loge's own player when it runs, otherwise in Jellyfin. The way in from the panel, the
// addresses to type on other devices, and the one a code leads to. Pure, so it is tested in Node.
import { appLink, HOME_IPV4 } from "../../../src/player/app-link.ts";
import type { Cfg } from "./api.ts";
import { isLocal } from "./host.ts";
import { watchesVideo } from "./steps.ts";

export type Kind = "home" | "tailnet" | "domain";
export interface At {
  kind: Kind;
  url: string;
}
/** What the last Apply set up for the player (GET /api/access/app). */
export type App = { serverId: string; addresses: At[] } | null | undefined;

interface Service {
  id: string;
  adopted: boolean;
  wanted: boolean;
  state: string;
  port: number | null;
  tailnet: string | null;
  open: string | null;
}
const JELLYFIN_PORT = 8096;
const PLAYER_PORT = 8090;

/**
 * The name other devices at home reach this server under. The one in the address bar, unless it leads somewhere else:
 * to this very computer, to the reverse proxy in front of the panel, or into the tailnet. Null when nobody knows.
 */
export function homeHost(at: { hostname: string; protocol: string }, lan: string | null | undefined): string | null {
  const name = at.hostname.toLowerCase();
  const elsewhere =
    isLocal(name) ||
    at.protocol === "https:" ||
    name.endsWith(".ts.net") ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(name);
  return elsewhere ? (lan ?? null) : at.hostname;
}

/** The player's addresses, and with them the code for a phone. */
export function playerAddresses(app: NonNullable<App>, hostname: string): At[] {
  const list = [...app.addresses];
  // Docker Desktop hides the computer's address from Loge. The one this page is open at leads here all the same.
  if (!list.some((a) => a.kind === "home") && HOME_IPV4.test(hostname))
    list.unshift({ kind: "home", url: `http://${hostname}:${PLAYER_PORT}` });
  return list;
}

/** The code's text: first the address a camera opens. With a domain that one, it works from everywhere. */
export function playerLink(app: NonNullable<App>, list: readonly At[], homeFirst = false): string | null {
  const domain = homeFirst ? undefined : list.find((a) => a.kind === "domain");
  return appLink(app.serverId, [...(domain ? [domain.url] : []), ...list.map((a) => a.url)]);
}

export interface WatchAt {
  app: "player" | "jellyfin";
  /** the user's own Jellyfin: its people and addresses are theirs */
  own: boolean;
  running: boolean;
  /** the way in from this page, as Loge's user where the panel signs in */
  open: string | null;
  /** the same for whoever is at this screen: with profiles the player asks who is watching first */
  watch: string | null;
  /** at home first */
  addresses: At[];
  /** the server's address at home is not known, though there is one */
  noHome: boolean;
  /** only the user knows the address: their proxy's name for the player, or where their own Jellyfin is published */
  theirs: "proxy" | "jellyfin" | null;
  /** the button leads to a sign-in with an account of the user's own Jellyfin, where Loge has none itself */
  ownLogin: boolean;
  /** what a code for a phone says; `homeFirst` for somebody who may watch at home only */
  code: (homeFirst: boolean) => string | null;
}

/** Null when there is nothing to watch: audiobooks only, or setup has not come this far. */
export function watchAt(p: {
  config: Partial<Cfg>;
  services: readonly Service[];
  lan: string | null | undefined;
  app: App;
  here: { hostname: string; protocol: string };
}): WatchAt | null {
  const { config: c, here } = p;
  const own = !!c.adopt?.jellyfin;
  // the Jellyfin this install uses: the user's own once it is adopted, even while a container of Loge's is still around
  const jf = p.services.find((s) => s.id === "jellyfin" && s.adopted === own);
  if (!c.storage || !jf || !watchesVideo(c)) return null;
  const host = homeHost(here, p.lan);
  // switched on and not applied yet, or switched off and still around: not the way to watch
  const player = p.services.find((s) => s.id === "player" && s.wanted && s.state === "running");

  const proxy = c.access?.mode === "proxy";
  // "My proxy does not say that it serves HTTPS": the player's sign-in then holds at the proxy's address only
  const proxyOnly = !!player && proxy && c.player?.cookies === "always";

  const known = player && p.app ? playerAddresses(p.app, here.hostname) : [];
  // Loge's own Jellyfin is on 8096 unless told otherwise; where the user's own is published only they know when Loge
  // found no port for it
  const port = player ? (player.port ?? PLAYER_PORT) : (jf.port ?? (own ? null : JELLYFIN_PORT));
  const home = known.filter((a) => a.kind === "home");
  // several network cards: the one this page came over leads the list
  home.sort((a, b) => Number(on(b, here.hostname)) - Number(on(a, here.hostname)));
  if (proxyOnly) home.length = 0;
  else if (!home.length && port && host) home.push({ kind: "home", url: `http://${host}:${port}` });
  const away = player ? known.filter((a) => a.kind !== "home") : jellyfinAway(c, jf.tailnet);

  const it = player ?? jf;
  const tailnet = it.tailnet && new URL(it.tailnet).hostname === here.hostname ? it.tailnet : null;
  const addresses = [...home, ...away];
  // the way there without the panel signing in
  const direct =
    tailnet ??
    (here.protocol === "https:" ? away.find((a) => a.kind === "domain")?.url : undefined) ??
    home[0]?.url ??
    (port && !proxyOnly && here.protocol === "http:" ? `http://${here.hostname}:${port}` : null);
  // The panel's own way signs in as Loge's user. An adopted Jellyfin has one only for Loge's Seerr (src/plugins/core.ts);
  // and from a page behind the user's proxy it would lead to the player's port on the proxy's name.
  const ownLogin = !!player && own && !(c.plugins?.includes("requests") && !c.adopt?.seerr);
  const signsIn = !ownLogin && !proxyOnly && !(proxy && here.protocol === "https:");
  const open = (signsIn && it.open) || direct;
  return {
    app: player ? "player" : "jellyfin",
    own,
    running: it.state === "running",
    open,
    watch: player && open === player.open ? `${open}?path=/login` : open,
    addresses,
    noHome: !home.length && port !== null && !proxyOnly,
    theirs: proxyOnly ? "proxy" : port === null ? "jellyfin" : null,
    ownLogin,
    code: (homeFirst) => {
      const first = ((homeFirst ? undefined : away.find((a) => a.kind === "domain")) ?? home[0] ?? away[0])?.url;
      const link = player && p.app ? playerLink(p.app, addresses, homeFirst) : null;
      // the apps' code leaves out a name like "nas": without it the plain address, not one that leads elsewhere
      return (first && link?.startsWith(`${first}/`) ? link : first) ?? null;
    },
  };
}

const on = (a: At, hostname: string) => new URL(a.url).hostname === hostname;

function jellyfinAway(c: Partial<Cfg>, tailnet: string | null): At[] {
  const a = c.access;
  if (a?.mode === "domain" && a.domain)
    return [{ kind: "domain", url: `https://${a.hosts?.jellyfin ?? "watch"}.${a.domain}` }];
  return a?.mode === "tailscale" && tailnet ? [{ kind: "tailnet", url: tailnet }] : [];
}
