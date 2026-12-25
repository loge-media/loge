// The household's profiles as the player sees them (they come with the settings; src/wire/household.ts makes them), and
// who may open one: at home, or also through Loge's own address in the tailnet when the owner said so
// (`player.openProfiles`). Only there are they shown, and only there may one without a real password be used. Jellyfin
// holds the same line for its own accounts; this check comes first, so a mistake in one of them opens nothing.
import { networkInterfaces } from "node:os";
import type { Context } from "hono";
import type { PlayerSettings } from "./contracts.ts";
import { type Cidr, inCidr, type Net, normalizeIp, parseCidr, type Trusted } from "./net.ts";
import type { AppEnv } from "./services.ts";

export type Profile = PlayerSettings["profiles"][number];

const ranges = (list: string[]) => list.map(parseCidr).filter((r): r is Cidr => r !== null);
/** The same networks Jellyfin is told are home (src/wire/jellyfin.ts), and this machine. */
const HOME = ranges(["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8"]);
/** Addresses in a tailnet. Some internet providers use the first range for their customers, so it alone proves nothing. */
const TAILNET = ranges(["100.64.0.0/10", "fd7a:115c:a1e0::/48"]);
/**
 * Set by proxies and tunnels Loge does not know. Loge's own proxy sets none of the first four and hands them on: it then
 * names that other proxy's address as the visitor's, which looks like home. The last one is its own mark for a request
 * that came with any of them or with an `X-Forwarded-*` header, which it replaces (src/access.ts).
 */
const FOREIGN = ["forwarded", "x-real-ip", "cf-connecting-ip", "true-client-ip", "x-loge-proxied"];
/** Who Tailscale Serve says is asking. Loge's Caddy lets it through on its listener for Serve only (src/access.ts). */
const TAILNET_USER = "tailscale-user-login";

/** This container's own networks: a visitor with an address in there is Docker itself, standing in for someone. */
export const ownNetworks = (): Cidr[] =>
  ranges(
    Object.values(networkInterfaces())
      .flatMap((list) => list ?? [])
      .flatMap((a) => (a.internal || !a.cidr ? [] : [a.cidr])),
  );

const matches = (ip: string, entry: string) => {
  const range = parseCidr(entry);
  return range ? inCidr(ip, range) : normalizeIp(entry) === ip;
};

export type Place = "home" | "tailnet" | "away";

/** Where this visitor is. Not known means away. */
export function placeOf(c: Context<AppEnv>, settings: PlayerSettings): Place {
  const net = c.get("net");
  if (proxied(c)) return "away";
  // from a peer that is not trusted: a proxy nobody named, speaking for someone unknown
  if (net.ip === net.peer && c.req.header("x-forwarded-for") !== undefined) return "away";
  const ip = normalizeIp(net.ip);
  if (settings.awayAddresses.some((a) => matches(ip, a))) return "away";
  // through Loge's proxy, from an address in the tailnet, as a person Serve knows. Without the last one it could be a
  // neighbour at the same provider, a visitor over Funnel or a tagged machine.
  if (net.ip !== net.peer && c.req.header(TAILNET_USER) && TAILNET.some((r) => inCidr(ip, r))) return "tailnet";
  if (!HOME.some((r) => inCidr(ip, r))) return "away";
  return !settings.hiddenIsHome && isHidden(c) ? "away" : "home";
}

/**
 * Whether this came straight from a device in the home network, over plain http. Only then does the player show who it is
 * (proof.ts): a stranger elsewhere could pass an app's question on through any other way in, and the answer back. A
 * proxy that says nothing about itself is caught by the HTTP/1.0 that some speak to the server behind them.
 */
export function straightFromHome(c: Context<AppEnv>, trusted: Trusted): boolean {
  const net = c.get("net");
  if (net.https || proxied(c)) return false;
  // a proxy that does not say for whom it asks: one that Loge knows, or one that it does not
  if (net.ip === net.peer && (trusted.has(net.peer) || c.req.header("x-forwarded-for") !== undefined)) return false;
  const http = (c.env as { incoming?: { httpVersion?: string } } | undefined)?.incoming?.httpVersion;
  if (http !== undefined && http !== "1.1") return false;
  const ip = normalizeIp(net.ip);
  return HOME.some((r) => inCidr(ip, r));
}

const proxied = (c: Context<AppEnv>): boolean => FOREIGN.some((h) => c.req.header(h) !== undefined);

/** Docker put an address of its own in place of the visitor's. */
const isHidden = (c: Context<AppEnv>): boolean =>
  c
    .get("ownNetworks")()
    .some((r) => inCidr(normalizeIp(c.get("net").ip), r));

/**
 * Notes what a visitor's address looked like. Where everybody comes with one of Docker's, no profile opens without a
 * real password, and only the owner can do something about it: the panel's profiles page says so.
 */
export function noteVisitor(c: Context<AppEnv>, visitors: { seen: boolean; hidden: boolean }): void {
  if (c.get("settings").hiddenIsHome || proxied(c)) return;
  if (isHidden(c)) visitors.hidden = true;
  else if (HOME.some((r) => inCidr(c.get("net").ip, r))) visitors.seen = true;
}

/** Whether a PIN is enough here: at home, or in the tailnet when it counts as home. */
const trusted = (c: Context<AppEnv>, settings: PlayerSettings): boolean => {
  const place = placeOf(c, settings);
  return place === "home" || (place === "tailnet" && settings.openProfiles === "tailnet");
};

/** Whether somebody signed in with this account may go on from where they are now: a PIN is for home (Jellyfin agrees). */
export function reachable(c: Context<AppEnv>, userId: string): boolean {
  const settings = c.get("settings");
  const p = profileOf(settings, userId);
  return !p || p.lock === "password" || trusted(c, settings);
}

/** Whether this visitor is shown the tiles. */
export const showsProfiles = (c: Context<AppEnv>, settings: PlayerSettings): boolean =>
  settings.openProfiles !== "never" && settings.profiles.length > 0 && trusted(c, settings);

/** Whether this profile may be used from where the visitor is, before anyone looks at its password. */
export function usable(c: Context<AppEnv>, settings: PlayerSettings, p: Profile): boolean {
  if (p.lock === "password") return true;
  return (p.lock === "pin" || settings.openProfiles !== "never") && trusted(c, settings);
}

/**
 * The visitor's address as Jellyfin gets to see it. A profile without a real password is for home only there as well, so
 * for one that the owner lets in over the tailnet it is left out: Jellyfin then sees the player, which is at home.
 */
export function addressFor(c: Context<AppEnv>, userId: string): Net["ip"] {
  const { ip } = c.get("net");
  const settings = c.get("settings");
  const p = profileOf(settings, userId);
  if (!p || p.lock === "password" || settings.openProfiles !== "tailnet") return ip;
  return placeOf(c, settings) === "tailnet" ? "unknown" : ip;
}

export const profileOf = (settings: PlayerSettings, userId: string): Profile | undefined =>
  settings.profiles.find((p) => p.userId === userId);

/** Both ways round, so signs that share only one case ("ſ" and "s") count as the same, as they may for Jellyfin. */
const fold = (s: string) => s.trim().normalize("NFC").toUpperCase().toLowerCase();

export const profileNamed = (settings: PlayerSettings, name: string): Profile | undefined =>
  settings.profiles.find((p) => fold(p.name) === fold(name));
