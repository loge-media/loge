// Whether the panel answers over plain http where the internet may reach it: on a rented server, or behind a port the
// router passes on. Loge only says so (web/src/ui/shell.tsx, src/doctor.ts) and never closes the way in, because it may
// be the only one. Only IPv4 counts: at home every device has a public IPv6 address, usually behind the router's firewall.
// A rented server whose own address is private (its provider maps the public one) is not recognised here; the panel's page
// still notices it by the address the visitor uses or comes from (src/panel/api.ts).
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { isPrivate, lanAddress, PANEL_PORT } from "../access.ts";
import type { Docker } from "../docker.ts";
import { selfId } from "../reconcile.ts";
import type { Store } from "../secrets.ts";

/** state.json: this host has a public address, and the panel's port is published on it. */
const KEY = "panel.onPublicAddress";

export const onPublicAddress = (store: Pick<Store, "get">): boolean => store.get<boolean>(KEY) === true;

/** An IPv4 address of the internet: none for private use, carrier NAT or a tailnet, tests, multicast. */
export function isPublicIpv4(address: string): boolean {
  const ip = address.replace(/^::ffff:/i, "");
  return isIP(ip) === 4 && !isPrivate(ip) && !/^(0|192\.0\.0|198\.1[89]|22[4-9]|2[34]\d|25[0-5])\./.test(ip);
}

type Me = NonNullable<Awaited<ReturnType<Docker["inspect"]>>>;

/** Whether the panel's port is open on the host's public address: not with `-p 127.0.0.1:8080:8080`. */
export function publishedOpenly(me: Pick<Me, "NetworkSettings">): boolean {
  if (me.NetworkSettings?.Networks?.host) return true;
  const at = me.NetworkSettings?.Ports?.[`${PANEL_PORT}/tcp`] ?? [];
  return at.some(({ HostIp: ip }) => !ip || ip === "0.0.0.0" || ip === "::" || isPublicIpv4(ip));
}

/** Looks once and notes the answer. False: nobody could tell yet (no helper image before the first storage test). */
export async function lookAtExposure(
  docker: Pick<Docker, "runOnce" | "hasImage" | "inspect">,
  store: Pick<Store, "get" | "set">,
  { lan = lanAddress, contained = () => existsSync("/.dockerenv") } = {},
): Promise<boolean> {
  const ip = await lan(docker);
  const me = contained() ? await docker.inspect(selfId()) : undefined;
  if (!ip || (contained() && !me)) return false;
  const open = isPublicIpv4(ip) && (!me || publishedOpenly(me));
  if (onPublicAddress(store) !== open) store.set(KEY, open);
  return true;
}

const RETRY_MS = 10 * 60_000;
const AGAIN_MS = 24 * 3_600_000;

/** While the panel runs: until there is an answer, then once a day. */
export function watchExposure(docker: Docker, store: Store): void {
  const look = async () => {
    const known = await lookAtExposure(docker, store).catch(() => false);
    setTimeout(look, known ? AGAIN_MS : RETRY_MS).unref();
  };
  void look();
}
