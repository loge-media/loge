// The name the pages show for this server. Usually the one in the browser's address bar; with the panel open on the
// server itself (localhost) that name is useless on a TV, so the server's address on the LAN stands in.

const LOCAL = ["localhost", "127.0.0.1", "::1", "[::1]"];

export const isLocal = (hostname: string) => LOCAL.includes(hostname.toLowerCase());

/** `lan`: the server's LAN address when the panel knows it. Null when the panel is open locally and it does not. */
export const shownHost = (hostname: string, lan: string | null | undefined): string | null =>
  isLocal(hostname) ? (lan ?? null) : hostname;

/** What stands in an address while the server's own is not known. */
export const HOST_PLACEHOLDER = "this-server's-address";
