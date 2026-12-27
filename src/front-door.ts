// Making the front door (Caddy) anew without closing it. Everybody in the household comes in through this one container,
// and it holds the ports of all services: a port that something else has must cost only the service it is for, and a new
// container that does not start must not cost the old one.
import type { Service } from "./catalog.ts";
import type { Ctx } from "./ctx.ts";
import type { ContainerSummary, Docker } from "./docker.ts";
import { helperLabels } from "./helpers.ts";
import { sleep } from "./http.ts";
import { busyPort, startWhenFree } from "./ports.ts";

/** state.json: the host ports the front door does without since the last Apply, because something else had them. */
const LEFT_OUT = "front.leftOut";

export const leftOut = (store: Pick<Ctx["store"], "get">): number[] => store.get<number[]>(LEFT_OUT) ?? [];

export function noteLeftOut(store: Ctx["store"], ports: number[]): void {
  if (`${ports}` !== `${leftOut(store)}`) store.set(LEFT_OUT, ports.length ? ports : undefined);
}

/** The service as the last Apply made it, without the ports in `leftOut`. What to compare its container with. */
export function asMade(svc: Service, without: number[]): Service {
  return svc.front && without.length ? svc.front.without(new Set(without)) : svc;
}

const portOf = (at: string) => Number(at.slice(at.lastIndexOf(":") + 1));

/**
 * The host ports of the front door that something else has, each with Docker's own words. Asked while the old container
 * still runs: a helper that does nothing publishes the ports the old one does not hold. Only Docker can tell, the panel
 * does not see which programs listen on the host. `which`: the ports to ask for.
 * `known`: found taken a moment ago.
 */
export async function takenPorts(
  ctx: Pick<Ctx, "docker" | "log">,
  svc: Service,
  cur: ContainerSummary | undefined,
  network: string,
  which: (port: number) => boolean = () => true,
  known: ReadonlyMap<number, string> = new Map(),
): Promise<Map<number, string>> {
  const held = new Set(cur?.State === "running" ? cur.Ports?.map((p) => p.PublicPort) : []);
  let ask = Object.entries(svc.ports ?? {}).filter(
    ([at]) => !held.has(portOf(at)) && !known.has(portOf(at)) && which(portOf(at)),
  );
  const taken = new Map(known);
  while (ask.length) {
    const error = await publish(ctx, svc, Object.fromEntries(ask), network);
    const port = error ? busyPort(error) : undefined;
    const rest = ask.filter(([at]) => portOf(at) !== port);
    // free, or no answer about a port: starting the new container shows the rest, and the old one comes back
    if (!error || !port || rest.length === ask.length) break;
    taken.set(port, error);
    ask = rest;
  }
  return taken;
}

/** Publish these ports for a moment; why Docker refused, if it did. */
async function publish(
  ctx: Pick<Ctx, "docker" | "log">,
  svc: Service,
  ports: Record<string, string>,
  network: string,
): Promise<string | undefined> {
  let id: string | undefined;
  try {
    id = await ctx.docker.create({
      name: `loge-helper-ports-${Date.now().toString(36)}`,
      image: svc.spec.image, // it is on this host already
      entrypoint: ["true"],
      restart: "no",
      labels: helperLabels(5 * 60_000),
      network,
      aliases: [],
      ports,
    });
    await startWhenFree(ctx.docker, id, ctx.log);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  } finally {
    if (id) await ctx.docker.remove(id).catch((e: Error) => ctx.log(`port check: ${e.message}`));
  }
}

/** The old container's name while the new one has to show that it runs. */
const asideName = (id: string) => `loge-${id}-before`;

/** Out of the way of the new container's name. It goes on running until the new one is ready to start. */
export const setAside = (docker: Docker, svc: Service, cur: ContainerSummary) =>
  docker.rename(cur.Id, asideName(svc.id));

/**
 * The new one (`made`, if Docker got that far) goes, and the one before it has its name again. The caller starts it.
 * Only by id: whatever else has the name by now is not Loge's to remove, and the old one then runs under the other name.
 */
export async function takeBack(
  ctx: Pick<Ctx, "docker" | "log">,
  svc: Service,
  before: ContainerSummary,
  made: string | undefined,
): Promise<void> {
  if (made) await ctx.docker.remove(made);
  await ctx.docker
    .rename(before.Id, `loge-${svc.id}`)
    .catch((e: Error) => ctx.log(`${svc.id}: keeps the name ${asideName(svc.id)}: ${e.message}`));
}

/**
 * After a run that was cut short while it made the front door anew: one container again, the new one only if it runs.
 * `lockCheck` throws when another run has taken over: that one settles it.
 */
export async function settleAside(
  ctx: Pick<Ctx, "docker" | "log">,
  svc: Service,
  lockCheck: () => void,
): Promise<void> {
  const list = await ctx.docker.listContainers("loge.managed=true");
  const named = (name: string) => list.find((c) => c.Names.includes(`/${name}`));
  const before = named(asideName(svc.id));
  if (!before) return;
  const now = named(`loge-${svc.id}`);
  const runs =
    now?.State === "running" &&
    (await staysUp(ctx.docker, now.Id).then(
      () => true,
      () => false,
    ));
  lockCheck();
  ctx.log(`${svc.id}: an earlier run was cut short; ${runs ? "the new container runs" : "back to the one before"}`);
  if (runs) return ctx.docker.remove(before.Id);
  if (now) await ctx.docker.remove(now.Id);
  try {
    await ctx.docker.rename(before.Id, `loge-${svc.id}`);
  } catch (e) {
    await ctx.docker.start(before.Id); // open under the other name rather than closed
    throw e;
  }
}

/**
 * Wait until Caddy has loaded its configuration. Its admin interface, open inside the container only, answers from then
 * on. Throws when the container ended or was started again meanwhile, and lets one pass that runs but does not answer.
 */
export async function staysUp(docker: Pick<Docker, "inspect" | "exec">, id: string, forMs = 20_000): Promise<void> {
  const restarts = (await docker.inspect(id))?.RestartCount ?? 0;
  const end = Date.now() + forMs;
  for (;;) {
    const c = await docker.inspect(id);
    if (!c?.State.Running || c.State.Status === "restarting" || (c.RestartCount ?? 0) > restarts)
      throw new Error(`it ends right after its start (exit code ${c?.State.ExitCode ?? "?"})`);
    const answers = await docker
      .exec(id, ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:2019/config/"])
      .then((r) => r.code === 0)
      .catch(() => false);
    if (answers || Date.now() >= end) return;
    await sleep(500);
  }
}
