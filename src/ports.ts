// A host port that is taken when a container starts: which one, and the wait for one that only a connection holds.
import type { Docker } from "./docker.ts";
import { sleep } from "./http.ts";

/**
 * From here on up Linux takes ports for outgoing connections (32768 to 60999, unless the host is set otherwise). The
 * ports for Tailscale Serve (TAILNET_PORTS in src/front.ts) are among them, so a connection from the host to itself can
 * have one by chance: Serve makes such connections all the time.
 */
const OUTGOING_FROM = 32_768;

/** A closed connection holds its port for 60 s (TIME_WAIT); Docker is refused it that long, too. */
const WAIT_MS = 70_000;

/**
 * The host port of Docker's "port is already allocated" / "address already in use" start error, if it is one. Docker 28.0
 * names the container's address and port right behind it ("for 0.0.0.0:8096:172.18.0.2:80/tcp"), later ones do not.
 */
export function busyPort(error: string): number | undefined {
  if (!/port is already allocated|address already in use/i.test(error)) return undefined;
  const m =
    /bind host port (?:for )?(?:\[[^\]]*\]|[\d.]*):(\d{1,5})/.exec(error) ??
    /:(\d{1,5})(?=(?:\/(?:tcp|udp))?:? (?:failed|bind|Error))/.exec(error);
  return m ? Number(m[1]) : undefined;
}

/** Whether an outgoing connection of the host can be what holds this port. */
export const outgoing = (port: number) => port >= OUTGOING_FROM;

/**
 * Start a container. While a port is taken that a passing connection may hold, try again until that one must be gone.
 * Every other error is thrown at once, also "already allocated": Docker says that when another container has the port.
 */
export async function startWhenFree(
  docker: Pick<Docker, "start">,
  id: string,
  log: (m: string) => void,
  waitMs = WAIT_MS,
  everyMs = 2000,
): Promise<void> {
  const end = Date.now() + waitMs;
  for (let first = true; ; first = false) {
    try {
      return await docker.start(id);
    } catch (e) {
      const msg = (e as Error).message;
      const port = /address already in use/i.test(msg) ? busyPort(msg) : undefined;
      if (!port || !outgoing(port) || Date.now() >= end) throw e;
      if (first)
        log(
          `port ${port} on this host is taken, perhaps only by a connection that is about to end; trying again for up to ${Math.round(waitMs / 1000)} s`,
        );
      await sleep(everyMs);
    }
  }
}
