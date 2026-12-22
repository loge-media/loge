// Bring containers to the desired state: network, storage folders, images, containers (recreate only on spec change), health.
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { PANEL_ALIAS } from "./access.ts";
import {
  CARRIES_LABEL,
  containerSpec,
  NETWORK,
  type Service,
  specHash,
  VIA_LABEL,
  versions,
  volumesOf,
} from "./catalog.ts";
import { type Ctx, type StepResult, WARNING } from "./ctx.ts";
import type { ContainerSummary } from "./docker.ts";
import { http, StopWaiting, until } from "./http.ts";
import {
  checkStorage,
  dropStaleNasVolumes,
  ensureImage as ensureImageOf,
  STORAGE_KNOWN_KEY,
  sharedRootWarning,
  storageKey,
} from "./storage.ts";

const LABELS = { "loge.managed": "true" };

/** If the controller itself runs in a container, attach it to the loge network so it reaches services by name. */
export async function attachSelf(ctx: Pick<Ctx, "docker">): Promise<boolean> {
  if (!existsSync("/.dockerenv")) return false;
  const self = selfId();
  await ctx.docker.ensureNetwork(NETWORK, LABELS);
  const info = await ctx.docker.call<{ NetworkSettings: { Networks: Record<string, unknown> } }>(
    "GET",
    `/containers/${self}/json`,
  );
  if (!info.NetworkSettings.Networks[NETWORK]) {
    await ctx.docker.call("POST", `/networks/${NETWORK}/connect`, {
      Container: self,
      EndpointConfig: { Aliases: [PANEL_ALIAS] },
    });
  }
  return true;
}

export function selfId(): string {
  try {
    const m = readFileSync("/proc/self/mountinfo", "utf8").match(/\/containers\/([0-9a-f]{64})\//);
    if (m?.[1]) return m[1];
  } catch {}
  return hostname();
}

export async function prepareStorage(ctx: Ctx): Promise<StepResult> {
  const r = await checkStorage(ctx.docker, ctx.config, ctx.log);
  if (!r.ok) return { service: "storage", step: "write test", status: "failed", detail: r.error };
  // said once, in the first run on this storage; afterwards what is in the folders is also Loge's own
  const warn = sharedRootWarning(ctx.config, r, ctx.store.get<string>(STORAGE_KNOWN_KEY));
  const key = storageKey(ctx.config);
  if (key && ctx.store.get<string>(STORAGE_KNOWN_KEY) !== key) ctx.store.set(STORAGE_KNOWN_KEY, key);
  if (warn) ctx.log(`warning: ${warn}`);
  const detail = r.lines.map((l) => l.text).join("; ");
  return { service: "storage", step: "folders", status: "ok", detail: warn ? `${WARNING}${warn} (${detail})` : detail };
}

const ensureImage = (ctx: Ctx, ref: string) => ensureImageOf(ctx.docker, ref, ctx.log);

export interface Reconciled {
  results: StepResult[];
  ids: Map<string, string>;
}

export async function reconcile(
  ctx: Ctx,
  wanted: Service[],
  preseed: (svc: Service, id: string) => Promise<void>,
  /** called before a container is recreated on another image (update: copy its volumes first) */
  beforeImageChange?: (svc: Service, id: string) => Promise<void>,
): Promise<Reconciled> {
  const results: StepResult[] = [];
  const ids = new Map<string, string>();
  await ctx.docker.ensureNetwork(NETWORK, LABELS);
  await stopOutsideVpn(ctx, wanted);

  // Pull in parallel, everything else in order.
  const pulls = await Promise.allSettled(wanted.map((s) => ensureImage(ctx, s.spec.image)));
  const existing = await ctx.docker.listContainers("loge.managed=true");

  const current = (id: string) => existing.find((c) => c.Names.includes(`/loge-${id}`));
  // A VPN that is switched off holds the ports and the name of what it carried.
  for (const c of existing) {
    const id = c.Labels["loge.service"];
    if (!c.Labels[CARRIES_LABEL] || halted(c) || wanted.some((w) => w.id === id)) continue;
    await ctx.docker.stop(c.Id);
    c.State = "exited";
    results.push({ service: id ?? "vpn", step: "container", status: "done", detail: "stopped (not used any more)" });
  }

  for (const [i, svc] of wanted.entries()) {
    const viaId = svc.via ? ids.get(svc.via) : undefined;
    if (svc.via && !viaId) {
      const cur = current(svc.id);
      if (cur && !halted(cur)) await ctx.docker.stop(cur.Id);
      results.push({
        service: svc.id,
        step: "container",
        status: "failed",
        detail: `not started: it works through the ${svc.via === "vpn" ? "VPN" : svc.via} only, which could not start`,
      });
      continue;
    }
    const pulled = pulls[i];
    if (pulled?.status === "rejected") {
      results.push({
        service: svc.id,
        step: "container",
        status: "failed",
        detail: String(pulled.reason?.message ?? pulled.reason),
      });
      continue;
    }
    const name = `loge-${svc.id}`;
    const hash = specHash(svc);
    const cur = current(svc.id);
    try {
      if (cur && cur.Labels["loge.spec-hash"] === hash && (!viaId || cur.Labels[VIA_LABEL] === viaId)) {
        // "created" proves the container never started. A crash or failed cleanup can leave it
        // with the right labels but incomplete files. Never reseed a previously running container.
        if (cur.State === "created") await preseed(svc, cur.Id);
        if (cur.State !== "running") await ctx.docker.start(cur.Id);
        // a container keeps the network it started in: after a restart of the one it lives in, that is a dead one
        const moved = cur.State === "running" && !!viaId && (await lostNetwork(ctx, cur.Id, viaId));
        if (moved) await ctx.docker.restart(cur.Id);
        ids.set(svc.id, cur.Id);
        results.push({
          service: svc.id,
          step: "container",
          status: cur.State === "created" || moved ? "done" : "ok",
          detail: moved ? "restarted (the VPN was)" : cur.State === "running" ? "unchanged" : "started",
        });
        continue;
      }
      if (cur) {
        if (beforeImageChange && cur.Image !== svc.spec.image) await beforeImageChange(svc, cur.Id);
        ctx.log(`recreate ${name} (spec changed)`);
        await ctx.docker.remove(cur.Id);
      }
      // NAS volumes come from prepareStorage with their mount options; never create them empty here.
      for (const v of volumesOf(svc).filter((v) => !v.startsWith("loge-nas-")))
        await ctx.docker.ensureVolume(v, { ...LABELS, "loge.service": svc.id });
      if (svc.ownVolumes) await chownVolumes(ctx, svc);
      const id = await ctx.docker.create(containerSpec(svc, hash, viaId));
      try {
        await preseed(svc, id);
      } catch (e) {
        // Prefer a clean retry. If removal fails the created-state branch above recovers it.
        await ctx.docker.remove(id).catch(() => {});
        throw e;
      }
      // A failed start keeps the container for a retry once e.g. a port is free.
      await ctx.docker.start(id);
      ids.set(svc.id, id);
      results.push({ service: svc.id, step: "container", status: "done", detail: cur ? "recreated" : "created" });
    } catch (e) {
      const msg = (e as Error).message;
      const hint = portConflict(msg) ? portHint(msg, await ctx.docker.listContainers().catch(() => [])) : noTunnel(msg);
      results.push({ service: svc.id, step: "container", status: "failed", detail: hint + msg });
    }
  }

  // NAS volumes of an older share or login, once no container uses them.
  await dropStaleNasVolumes(
    ctx.docker,
    wanted.flatMap((w) => volumesOf(w)),
  );

  // Containers labelled by Loge that are no longer wanted (plugin turned off) are stopped, never deleted with data.
  for (const c of existing) {
    const svc = c.Labels["loge.service"];
    if (svc && !wanted.some((w) => w.id === svc) && c.State === "running") {
      await ctx.docker.stop(c.Id);
      results.push({ service: svc, step: "container", status: "done", detail: "stopped (plugin off)" });
    }
  }
  return { results, ids };
}

/** Not running, and not about to: a crashing container that Docker keeps restarting is up again in a moment. */
const halted = (c: ContainerSummary) => ["created", "exited", "dead"].includes(c.State);

/**
 * Behind a VPN, a service never runs with a network of its own, whatever fails later in the run: one that is not in the
 * network of the container that carries it now stops first. reconcile() starts it again once it is in there.
 */
export async function stopOutsideVpn(ctx: Pick<Ctx, "docker">, wanted: Service[]): Promise<void> {
  const via = wanted.filter((s) => s.via);
  if (!via.length) return;
  const existing = await ctx.docker.listContainers("loge.managed=true");
  const current = (id: string | undefined) => existing.find((c) => c.Names.includes(`/loge-${id}`));
  for (const svc of via) {
    const cur = current(svc.id);
    if (!cur || halted(cur)) continue;
    if (cur.Labels[VIA_LABEL] && cur.Labels[VIA_LABEL] === current(svc.via)?.Id) continue;
    await ctx.docker.stop(cur.Id);
  }
}

/** Whether a container that lives in another one's network started before that one did. */
export async function lostNetwork(ctx: Pick<Ctx, "docker">, id: string, viaId: string): Promise<boolean> {
  const [own, via] = await Promise.all([ctx.docker.inspect(id), ctx.docker.inspect(viaId)]);
  const [a, b] = [own, via].map((c) => Date.parse(c?.State.StartedAt ?? ""));
  return !!a && !!b && a < b;
}

/** The host port of Docker's "port is already allocated" / "address already in use" start error, if it is one. */
function portConflict(error: string): number | undefined {
  if (!/port is already allocated|address already in use/i.test(error)) return undefined;
  const m = /:(\d{1,5})(?=(?:\/(?:tcp|udp))?:? (?:failed|bind|Error))/.exec(error);
  return m ? Number(m[1]) : undefined;
}

/** A host without tunnel devices: some NAS systems, or Docker inside an LXC container that was not given one. */
const noTunnel = (error: string) =>
  /\/dev\/net\/tun/.test(error)
    ? "This host has no tunnel device, which the VPN needs. Load the kernel module “tun” on it (modprobe tun), or allow /dev/net/tun in the settings of the virtual machine or LXC container, then run Apply again. "
    : "";

/** The running container that publishes this host port, if one does. */
export function portOwner(port: number, containers: ContainerSummary[]): ContainerSummary | undefined {
  return containers.find((c) => c.State === "running" && c.Ports?.some((p) => p.PublicPort === port));
}

/** A taken host port in words: which running container publishes it, or how to find the program on the host. */
export function portHint(error: string, containers: ContainerSummary[]): string {
  const port = portConflict(error);
  if (!port) return "";
  const owner = portOwner(port, containers);
  const who = owner
    ? `container "${(owner.Names[0] ?? owner.Id.slice(0, 12)).replace(/^\//, "")}". Stop that container`
    : `a program on the host (find it with: ss -ltnp 'sport = :${port}'). Stop it`;
  return `Port ${port} on this host is already in use by ${who}, or free the port, then run Apply again. `;
}

/**
 * Everything in the volumes, not only their top folder: after a changed uid the files in them still belong to the old
 * one. Never the user's NAS share, which is mounted as a volume, too.
 */
async function chownVolumes(ctx: Ctx, svc: Service): Promise<void> {
  const vols = volumesOf(svc).filter((v) => !v.startsWith("loge-nas-"));
  if (!vols.length) return;
  const helper = versions.images.helper as string;
  await ensureImage(ctx, helper);
  const res = await ctx.docker.runOnce(
    helper,
    ["chown", "-Rh", svc.ownVolumes as string, ...vols.map((_, i) => `/v${i}`)],
    vols.map((v, i) => `${v}:/v${i}`),
    undefined,
    undefined,
    600_000, // a library's covers can be many files
  );
  if (res.code !== 0) throw new Error(`chown volumes: ${res.output}`);
}

/**
 * Why waiting for this container's health is pointless: it has exited (or died), or it was restarted 3 or more
 * times since the wait began. `undefined` while it may still come up.
 */
export function brokenContainer(
  c: { State: { Status: string; ExitCode?: number; OOMKilled?: boolean }; RestartCount?: number },
  restartsAtStart: number,
): string | undefined {
  const st = c.State;
  if (st.Status === "exited" || st.Status === "dead") {
    return st.OOMKilled ? "was killed: out of memory" : `exited with code ${st.ExitCode ?? "?"}`;
  }
  const restarts = (c.RestartCount ?? 0) - restartsAtStart;
  if (restarts >= 3) {
    return `keeps restarting (${restarts} restarts, last exit code ${st.ExitCode ?? "?"}${st.OOMKilled ? ", out of memory" : ""})`;
  }
  return undefined;
}

/**
 * Wait until every service with a health path answers 2xx/3xx, and every other one runs (in parallel). A container
 * that has exited or keeps restarting fails at once instead of after the full timeout.
 */
export async function waitHealthy(
  ctx: Ctx,
  wanted: Service[],
  ids: Map<string, string>,
  timeoutMs = 300_000,
  everyMs = 2000,
): Promise<StepResult[]> {
  return Promise.all(
    wanted
      .filter((s) => ids.has(s.id))
      .map(async (svc): Promise<StepResult> => {
        const t0 = Date.now();
        const name = `loge-${svc.id}`;
        const look = () => ctx.docker.inspect(name).catch(() => undefined);
        const restartsAtStart = (await look())?.RestartCount ?? 0;
        /** The container as it is now; ends the wait when it has stopped for good or keeps crashing. */
        const container = async () => {
          const c = await look();
          if (!c) return undefined;
          const why = brokenContainer(c, restartsAtStart);
          if (why) throw new StopWaiting(`${svc.id} ${why}`);
          return c;
        };
        try {
          if (!svc.health) {
            await until(
              `${svc.id} running`,
              async () => {
                const c = await container();
                return c?.State.Running && c.State.Status !== "restarting";
              },
              60_000,
              everyMs,
            );
          } else {
            const url = ctx.url(svc.id) + svc.health;
            await until(
              `${svc.id} health`,
              async () => {
                await container();
                const r = await http(url, { timeoutMs: 5000 });
                return r.status >= 200 && r.status < 400;
              },
              timeoutMs,
              everyMs,
            );
          }
          return { service: svc.id, step: "health", status: "ok", detail: `${Math.round((Date.now() - t0) / 1000)} s` };
        } catch (e) {
          const id = ids.get(svc.id);
          const tail = id ? (await ctx.docker.logs(id, 5)).trim().split("\n").pop() : "";
          return {
            service: svc.id,
            step: "health",
            status: "failed",
            detail: `${(e as Error).message}${tail ? ` | log: ${tail}` : ""}`,
          };
        }
      }),
  );
}
