// Loge's image was changed without the "Updates" page: with Compose, by Watchtower, or by hand. Found when the panel
// starts, and written down as an update whose swap is done, so the services follow the way they do after "Update"
// (`finishUpdate` in src/panel/server.ts), with the same copies first. See docs/updates.md.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { versions } from "./catalog.ts";
import type { Docker } from "./docker.ts";
import { recordedRelease } from "./installed.ts";
import { acquireRunLock } from "./lock.ts";
import type { Change } from "./releases.ts";
import type { Store } from "./secrets.ts";
import { backupName, finishPlan, nowDir, type Plan, readPlan, updateSpaceCheck, writePlan } from "./update.ts";
import { backupData, hasManifest, updDir } from "./update-copy.ts";
import { cmpVersion } from "./version.ts";

/** So often may Loge be restarted while the services follow, before it leaves the rest to a person. */
const MAX_STARTS = 3;

/**
 * At start, before the release is recorded and before anything of this release writes to /data. An older image than the
 * one before changes no service by itself: data that a newer version has used may be of no use to an older one.
 */
export async function noticeNewImage(dataDir: string, store: Store): Promise<void> {
  const open = readPlan(dataDir);
  if (open?.status === "swapping") return; // the panel's own way (`pendingPlan`)
  if (open?.status === "applying" && open.to === versions.loge) {
    if (!open.external) return;
    open.starts = (open.starts ?? 1) + 1;
    if (open.starts <= MAX_STARTS) return writePlan(dataDir, open);
    const why = `Loge was restarted ${MAX_STARTS} times while the services were getting their new versions. Look at Loge's log, then apply again`;
    return finishPlan(dataDir, open, "failed", why);
  }
  const from = recordedRelease(store, dataDir);
  if (!from || from === versions.loge) return;
  // the services' data is a mix and only the release that was rolling back can put it right: its plan and copy stay
  if (open?.kind === "rollback" && open.status === "failed" && !open.swapped && hasManifest(nowDir(dataDir))) {
    console.error(`update: a rollback of Loge ${open.from} was cut short; start that release again first`);
    return;
  }
  // a third release came before the one before had finished: the services may be half-way, and follow from there
  if (open?.status === "applying") finishPlan(dataDir, open, "failed", `Loge ${versions.loge} runs instead`);
  if (!store.get("panel.setupDone") || !existsSync(join(dataDir, "loge.yaml"))) return;

  const older = cmpVersion(versions.loge, from) < 0;
  const plan: Plan = {
    kind: "update",
    external: true,
    from,
    to: versions.loge,
    fromImage: "",
    toImage: "",
    container: "",
    backup: backupName(from),
    status: "applying",
    log: [],
    at: new Date().toISOString(),
    ...(older ? {} : { swapped: true, starts: 1 }),
  };
  console.log(`update: Loge ${from} ran here before, this is ${versions.loge}`);
  // first the plan: should the copy fail, every Apply makes up for it before it changes a service (`updateSnapshot`)
  if (older)
    finishPlan(
      dataDir,
      plan,
      "failed",
      `Loge ${versions.loge} is older than ${from}, which ran here before. The services keep their versions, because older ones may not read their data any more. Set Loge's image to ${from} or newer again. Apply would bring the older versions in, after a copy of the data`,
    );
  else writePlan(dataDir, plan);
  try {
    const lock = acquireRunLock(dataDir, "update");
    try {
      await backupData(dataDir, join(updDir(dataDir), plan.backup));
    } finally {
      lock.release();
    }
  } catch (e) {
    console.error(`update: settings not copied yet: ${(e as Error).message}`);
  }
}

/** Throws a sentence when the copies would not fit. The old release is gone, so what changes is read from the containers. */
export async function roomToFollow(docker: Docker, dataDir: string, log: (m: string) => void): Promise<void> {
  const changes: Change[] = [];
  for (const c of await docker.listContainers("loge.managed=true")) {
    const what = c.Labels["loge.service"];
    if (what && c.Image !== versions.images[what]) changes.push({ what });
  }
  await updateSpaceCheck(docker, dataDir, changes, undefined, log);
}
