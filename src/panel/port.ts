// The host port the panel is published on, for every address that leads a browser back to the panel.
import { existsSync } from "node:fs";
import { PANEL_PORT } from "../access.ts";
import type { Docker } from "../docker.ts";
import { selfId } from "../reconcile.ts";
import { publishedAt } from "../tailscale.ts";

/** How long a failed lookup stands. Docker may be slow or restarting just when the panel starts. */
const RETRY_AFTER_MS = 5000;

type Inspected = Awaited<ReturnType<Docker["inspect"]>>;

/** The port Docker gave, which with `-p 8080` is one of its own choice; else the one that was asked for. */
export function panelPortIn(me: NonNullable<Inspected>): number {
  const key = `${PANEL_PORT}/tcp`;
  const at = publishedAt(me.NetworkSettings?.Ports?.[key]) ?? publishedAt(me.HostConfig?.PortBindings?.[key]);
  return Number(at?.HostPort) || PANEL_PORT;
}

/** Looks the port up once; after a failed lookup it answers the container port and asks Docker again a little later. */
export function panelPortOf(
  docker: Pick<Docker, "inspect">,
  {
    contained = () => existsSync("/.dockerenv"),
    now = Date.now,
  }: { contained?: () => boolean; now?: () => number } = {},
): () => Promise<number> {
  let last: { port: Promise<number>; retryAt: number } | undefined;
  return () => {
    if (!last || now() >= last.retryAt) {
      const seen = { port: Promise.resolve(PANEL_PORT), retryAt: Number.POSITIVE_INFINITY };
      if (contained())
        seen.port = docker
          .inspect(selfId())
          .catch(() => undefined)
          .then((me) => {
            if (me) return panelPortIn(me);
            seen.retryAt = now() + RETRY_AFTER_MS;
            return PANEL_PORT;
          });
      last = seen;
    }
    return last.port;
  };
}
