// The code the panel shows for Loge's apps (docs/player.md §2.4.4): the player's own address, with everything else behind
// the `#`. So a phone's camera opens the player in the browser, and nothing behind the `#` is sent anywhere. No secret
// is in it. Pure and without imports from Node: the panel's pages use it too.

/** An IPv4 address of a home network. A code or a list names plain http for nothing else. */
export const HOME_IPV4 = /^(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/;
const MAX = 8;

/** An address as an app may use it, without a path: https, or http to a home network. Null for anything else. */
export function plainOrigin(address: string): string | null {
  let u: URL;
  try {
    u = new URL(address);
  } catch {
    return null;
  }
  if (u.username || u.password || u.pathname !== "/" || u.search || u.hash) return null;
  if (u.protocol === "https:") return u.origin;
  return u.protocol === "http:" && HOME_IPV4.test(u.hostname) ? u.origin : null;
}

/** The first address is the one a camera opens. Null without any. */
export function appLink(serverId: string, addresses: readonly string[]): string | null {
  const [first, ...more] = [...new Set(addresses.map(plainOrigin).filter((a) => a !== null))].slice(0, MAX);
  return first ? `${first}/#loge=1&id=${serverId}${more.map((a) => `&at=${a}`).join("")}` : null;
}

/** What an app reads from it; null for any other code. */
export function readAppLink(text: string): { serverId: string; addresses: string[] } | null {
  const cut = text.indexOf("#");
  if (cut < 0) return null;
  const fields = new URLSearchParams(text.slice(cut + 1));
  const serverId = fields.get("id") ?? "";
  if (fields.get("loge") !== "1" || !/^[0-9a-f]{32}$/.test(serverId)) return null;
  const addresses = [text.slice(0, cut), ...fields.getAll("at")].map(plainOrigin);
  if (addresses.length > MAX || addresses.some((a) => a === null)) return null;
  return { serverId, addresses: addresses as string[] };
}
