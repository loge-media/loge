// Whether everything Loge runs is up, for an uptime monitor (GET /api/health/stack). It is asked without a sign-in, and
// the panel may be on the internet: so the answer is yes or no and never why, and however often it is asked, Docker and
// the files are looked at twice a minute at most.
import { isAdopted } from "../config.ts";
import { Secrets } from "../ctx.ts";
import type { ContainerSummary, Docker } from "../docker.ts";
import { fromTheFuture, jobStates } from "../jobs.ts";
import { jobs, services } from "../plugins/index.ts";
import { Store } from "../secrets.ts";
import type { Desired } from "./desired.ts";

const KEEP_MS = 30_000;
const DOCKER_MS = 5_000;

export interface StackDeps {
  dataDir: string;
  store: Pick<Store, "get">;
  docker: Pick<Docker, "listContainers">;
  desired: Pick<Desired, "current">;
  /** an Apply or an update is at work: it stops and starts containers itself */
  busy: () => boolean;
  /** settings are saved that no Apply has set up yet: their containers are not there, and nothing is wrong */
  pending: () => boolean;
  keepMs?: number;
  dockerMs?: number;
}

/** Docker adds what its health check says to the status: "Up 3 days (unhealthy)". A starting one is not down. */
const up = (c: ContainerSummary) => c.State === "running" && !/\(unhealthy\)/.test(c.Status ?? "");

async function look(d: StackDeps): Promise<boolean> {
  // a monitor that was set up before Loge raises no alarm
  if (!d.store.get("panel.setupDone")) return true;
  const cfg = d.desired.current();
  if (!cfg) return false;
  const now = Date.now();
  const last = jobStates(d.store as Store);
  if (jobs(cfg).some((j) => last[j.id]?.status === "failed" && !fromTheFuture(last[j.id]?.at ?? "", now))) return false;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Docker does not answer")), d.dockerMs ?? DOCKER_MS);
  });
  const all = await Promise.race([d.docker.listContainers(), late]).finally(() => clearTimeout(timer));
  const pending = d.pending();
  // read-only: a stranger's question must not make Loge write a secret
  const wanted = services(cfg, new Secrets(new Store(d.dataDir, { readOnly: true }), cfg));
  for (const s of wanted) {
    if (s.optional || isAdopted(cfg, s.id)) continue;
    const c = all.find((x) => x.Labels?.["loge.managed"] === "true" && x.Names.includes(`/loge-${s.id}`));
    if (c ? !up(c) : !pending) return false;
  }
  // the user's own containers that Loge uses
  for (const a of Object.values(cfg.adopt)) {
    const c = all.find((x) => x.Names.includes(`/${a?.container}`));
    if (c ? !up(c) : !pending) return false;
  }
  return true;
}

/** Asks at most once per `keepMs`, whatever the answer was; everybody who asks meanwhile gets the same one. */
export function stackHealth(d: StackDeps): () => Promise<boolean> {
  let kept: { until: number; ok: Promise<boolean> } | undefined;
  let before = true;
  return () => {
    if (!kept || Date.now() >= kept.until) {
      const ok = d.busy() ? Promise.resolve(before) : look(d).catch(() => false);
      kept = { until: Date.now() + (d.keepMs ?? KEEP_MS), ok };
      void ok.then((v) => {
        before = v;
      });
    }
    return kept.ok;
  };
}
