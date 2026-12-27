// After a restart of the host or of Docker, Docker starts every container once. When a port is taken at that moment (a
// connection of Tailscale Serve that has just closed holds one for a minute), it stores the error and leaves the
// container down, although the port is free soon after. The panel looks for such containers of Loge's own and starts them.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { specHash } from "./catalog.ts";
import { type Config, loadConfig } from "./config.ts";
import type { Ctx } from "./ctx.ts";
import type { ContainerSummary, Docker } from "./docker.ts";
import { makeCtx } from "./engine.ts";
import { asMade, leftOut } from "./front-door.ts";
import { acquireRunLock, LockedError, lockHolder } from "./lock.ts";
import { putOnOwnNetwork } from "./networks.ts";
import { services } from "./plugins/index.ts";
import { busyPort } from "./ports.ts";
import { portHint } from "./reconcile.ts";
import { Store } from "./secrets.ts";
import { applyProblem, readPlan } from "./update.ts";

/** One try a minute. What is still taken then is not a connection that is about to end. */
export const TRIES = 10;

type MakeCtx = (dataDir: string, config: Config, log: (m: string) => void) => Promise<Pick<Ctx, "config" | "secrets">>;

export interface PortRetry {
  docker: Pick<Docker, "listContainers" | "inspect" | "start" | "call">;
  dataDir: string;
  /** a run or an update of this process, also before it holds the run lock */
  engineBusy: () => boolean;
  log?: (m: string) => void;
  ctxOf?: MakeCtx;
}

/**
 * The port that kept Docker from starting this container, if that is why it is down. Docker clears the error at the next
 * good start, so a container that ran since and then crashed or was stopped by the user has none.
 */
async function keptDownBy(docker: PortRetry["docker"], id: string): Promise<number | undefined> {
  const state = (await docker.inspect(id))?.State;
  return state?.Status === "exited" ? busyPort(state.Error ?? "") : undefined;
}

/** An update or a rollback is not through, or was cut short: its containers may be down on purpose. */
const midUpdate = (dataDir: string) => {
  const plan = readPlan(dataDir);
  return (!!plan && !plan.done) || !!applyProblem(dataDir);
};

/** Looks once. `tries`: how often each container was tried so far, kept by the caller from one look to the next. */
export async function retryPorts(
  { docker, dataDir, engineBusy, log = console.log, ctxOf = makeCtx }: PortRetry,
  tries: Map<string, number>,
): Promise<void> {
  const path = join(dataDir, "loge.yaml");
  const busy = () => engineBusy() || !existsSync(path) || midUpdate(dataDir);
  if (busy() || lockHolder(dataDir)) return;

  const down: ContainerSummary[] = [];
  for (const c of await docker.listContainers("loge.managed=true"))
    if (c.State === "exited" && (await keptDownBy(docker, c.Id))) down.push(c);
  // one that is up again, or down for another reason, starts from zero the next time
  for (const id of tries.keys()) if (!down.some((c) => c.Id === id)) tries.delete(id);
  const due = down.filter((c) => (tries.get(c.Id) ?? 0) < TRIES);
  if (!due.length) return;

  // Only what the next Apply would start as it is: not a service that was switched off or adopted, nor an old container.
  const ctx = await ctxOf(dataDir, loadConfig(path), () => {});
  const wanted = services(ctx.config, ctx.secrets);
  const without = leftOut(new Store(dataDir, { readOnly: true }));
  const ours = due.flatMap((c) => {
    const svc = wanted.find((w) => c.Names.includes(`/loge-${w.id}`));
    return svc && c.Labels["loge.spec-hash"] === specHash(asMade(svc, without)) ? [{ id: c.Id, name: svc.id }] : [];
  });
  if (!ours.length) return;

  let lock: ReturnType<typeof acquireRunLock>;
  try {
    lock = acquireRunLock(dataDir, "start of a service", log);
  } catch (e) {
    if (e instanceof LockedError) return; // the next look
    throw e;
  }
  try {
    for (const { id, name } of ours) {
      lock.check();
      // asked again under the lock: an Apply or an update may have been and gone since
      if (busy()) return;
      const port = await keptDownBy(docker, id);
      if (!port) continue;
      const n = (tries.get(id) ?? 0) + 1;
      tries.set(id, n);
      try {
        await putOnOwnNetwork(docker, name, id); // the start that Docker refused may have taken it off
        await docker.start(id);
        log(`${name}: started again; Docker could not start it because port ${port} on this host was taken`);
      } catch (e) {
        const msg = (e as Error).message;
        const taken = busyPort(msg);
        if (!taken) {
          tries.set(id, TRIES);
          log(`${name}: does not start: ${msg}`);
        } else if (n >= TRIES) {
          const hint = portHint(msg, await docker.listContainers().catch(() => []));
          log(`${name}: still not started after ${TRIES} tries. ${hint.trim()}`);
        } else if (n === 1)
          log(`${name}: not started, port ${taken} on this host is taken; trying again every minute, ${TRIES} times`);
      }
    }
  } finally {
    lock.release();
  }
}

/** While the panel runs: a look every minute. Returns a stop function. */
export function keepPortsRetried(o: PortRetry, everyMs = 60_000): () => void {
  const tries = new Map<string, number>();
  let looking = false;
  let said = "";
  const t = setInterval(async () => {
    if (looking) return;
    looking = true;
    try {
      await retryPorts(o, tries);
      said = "";
    } catch (e) {
      const why = (e as Error).message; // Docker away, a loge.yaml that does not parse: once, not every minute
      if (why !== said) console.error(`port retry: ${why}`);
      said = why;
    } finally {
      looking = false;
    }
  }, everyMs);
  t.unref();
  return () => clearInterval(t);
}
