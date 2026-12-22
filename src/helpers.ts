// Short-lived helper containers (label loge.helper=true) remove themselves in a `finally`, which never runs when the
// controller dies in between (docker stop, OOM, reboot). cleanupHelpers() removes what such an interruption left.
import type { ContainerSummary, Docker } from "./docker.ts";

export const HELPER_LABEL = "loge.helper";
/** ISO time after which a still-running helper counts as left behind (its own timeout plus a margin). */
export const UNTIL_LABEL = "loge.helper.until";

/** Labels for a helper that may run for `maxMs`. */
export function helperLabels(maxMs: number, now = Date.now()): Record<string, string> {
  return { [HELPER_LABEL]: "true", [UNTIL_LABEL]: new Date(now + maxMs + 60_000).toISOString() };
}

/** A stopped or never started helper younger than this may still be in use (between create and start, or exit and logs). */
const GRACE_MS = 2 * 60_000;
/** Running helpers without an until label (made by an older Loge): the longest runOnce timeout is 1 h. */
const LEGACY_MAX_MS = 70 * 60_000;

/** Whether a helper container is one an interrupted run left behind (the rule `loge doctor` reports by, too). */
export function leftover(c: ContainerSummary, now: number): boolean {
  const name = (c.Names[0] ?? "").replace(/^\//, "");
  const age = c.Created === undefined ? Number.POSITIVE_INFINITY : now - c.Created * 1000;
  if (!["running", "paused", "restarting"].includes(c.State)) return c.State !== "removing" && age > GRACE_MS;
  // the update helper may be the one that just started this controller
  if (name.endsWith("-updater")) return false;
  const until = Date.parse(c.Labels[UNTIL_LABEL] ?? "");
  if (!Number.isNaN(until)) return now > until;
  return (name === "loge-portcheck" || name.startsWith("loge-helper-")) && age > LEGACY_MAX_MS;
}

/** Remove left-over helper containers; returns how many. Errors are logged, never thrown. */
export async function cleanupHelpers(
  docker: Pick<Docker, "listContainers" | "remove">,
  log: (m: string) => void,
  now = Date.now(),
): Promise<number> {
  let list: ContainerSummary[];
  try {
    list = await docker.listContainers(`${HELPER_LABEL}=true`);
  } catch (e) {
    log(`helper cleanup: ${(e as Error).message}`);
    return 0;
  }
  let removed = 0;
  for (const c of list.filter((x) => leftover(x, now))) {
    try {
      await docker.remove(c.Id);
      removed++;
    } catch (e) {
      log(`helper cleanup: ${(c.Names[0] ?? c.Id).replace(/^\//, "")}: ${(e as Error).message}`);
    }
  }
  if (removed) log(`removed ${removed} leftover helper container${removed === 1 ? "" : "s"}`);
  return removed;
}
