// The household's profiles as the player sees them (they come with the settings; src/wire/household.ts makes them), and
// who counts as at home: only there are they shown, and only there may one without a real password be used. Jellyfin
// holds the same line for its own accounts; this check comes first, so a mistake in one of them opens nothing.
import type { Context } from "hono";
import type { PlayerSettings } from "./contracts.ts";
import { inCidr, type Net, normalizeIp, parseCidr } from "./net.ts";
import type { AppEnv } from "./services.ts";

export type Profile = PlayerSettings["profiles"][number];

/** The same networks Jellyfin is told are home (src/wire/jellyfin.ts), and this machine. */
const HOME = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8"].map(parseCidr);
/**
 * Set by proxies and tunnels Loge does not know. Loge's own proxy sets none of these and hands them on: it then names
 * that other proxy's address as the visitor's, which looks like home.
 */
const FOREIGN = ["forwarded", "x-real-ip", "cf-connecting-ip", "true-client-ip"];

const matches = (ip: string, entry: string) => {
  const range = parseCidr(entry);
  return range ? inCidr(ip, range) : normalizeIp(entry) === ip;
};

/** Whether this visitor is on the home network. Not known means no. */
export function atHome(c: Context<AppEnv>, net: Net, settings: PlayerSettings): boolean {
  if (FOREIGN.some((h) => c.req.header(h) !== undefined)) return false;
  // from a peer that is not trusted: a proxy nobody named, speaking for someone unknown
  if (net.ip === net.peer && c.req.header("x-forwarded-for") !== undefined) return false;
  const ip = normalizeIp(net.ip);
  return HOME.some((r) => r && inCidr(ip, r)) && !settings.awayAddresses.some((a) => matches(ip, a));
}

export const profileOf = (settings: PlayerSettings, userId: string): Profile | undefined =>
  settings.profiles.find((p) => p.userId === userId);

/** Both ways round, so signs that share only one case ("ſ" and "s") count as the same, as they may for Jellyfin. */
const fold = (s: string) => s.trim().normalize("NFC").toUpperCase().toLowerCase();

export const profileNamed = (settings: PlayerSettings, name: string): Profile | undefined =>
  settings.profiles.find((p) => fold(p.name) === fold(name));
