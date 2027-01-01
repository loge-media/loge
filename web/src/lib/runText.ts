// A run's rows in words. The engine names its steps for itself ("health", "container"); a person reads what was done.

import { CHECK_NET } from "../../../src/offline.ts";
import { serviceName } from "../../../src/plugins/meta.ts";
import type { Progress } from "../../../src/progress.ts";

const STEPS: Record<string, string> = {
  health: "starts and answers",
  container: "container",
  port: "port",
  adopt: "your own container",
  version: "Docker version",
  cleanup: "clean up",
};
const STATUS: Record<string, string> = { ok: "ok", done: "changed", failed: "failed", skipped: "skipped" };

const size = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);

/** What a run is doing now, in a sentence. */
export function progressText(p: Progress): string {
  if (p.stage === "images") {
    const came = p.bytes >= 1e6 ? `, about ${size(p.bytes)} so far` : "";
    return `Downloading the services: ${p.ready} of ${p.total} ready${came}. Depending on your internet connection this can take a while.`;
  }
  if (p.stage === "containers") return "Starting the services.";
  if (p.stage === "health") return "Waiting until every service answers.";
  return "Connecting the services to each other.";
}

/** How long nothing may come in before the page says so. */
export const QUIET_MS = 30_000;
/** True also when it is Docker that is slow, and when the line is back: a run does not wait for it for long. */
export const QUIET_TEXT =
  "No new data has come in for half a minute. Is your internet connection working? If something is missing at the end, press “Try again”: Loge then downloads only what is missing.";

export const stepText = (step: string) => STEPS[step] ?? step;
export const statusText = (status: string) => STATUS[status] ?? status;

/**
 * What to do about a failed Apply. Without its media folder Loge changes nothing at all, a taken port stops one service
 * only, without the internet a new run is all that helps, and a service that does not run is the cause of all that was
 * skipped over it.
 */
export function failedText(
  results: { service: string; step: string; status: string; detail?: string }[],
  checks: { ok: boolean }[] = [],
): string {
  const failed = results.filter((r) => r.status === "failed");
  if (failed.some((r) => r.service === "storage"))
    return "Loge cannot use the media folder, so it stopped before it changed any service. The red row below says why.";
  if (failed.length && failed.every((r) => r.step === "port") && checks.every((c) => c.ok))
    return "Something else on this server has a port that Loge needs: the red rows below say which, and what to do. Everything else runs.";
  if (failed.some((r) => r.detail?.includes(CHECK_NET)))
    return `Loge could not get everything it needs from the internet. ${CHECK_NET}, then try again. The red rows below say what is missing; what depends on it can be red as well.`;
  const down = failed.filter((r) => r.step === "health").map((r) => serviceName(r.service));
  if (!down.length)
    return "Something did not work: the red rows below say what. Run it again first; a service that was still starting often answers the second time. If it fails again, open Services and read that service's log.";
  const one = down.length === 1;
  return `${new Intl.ListFormat("en").format(down)} ${one ? "does" : "do"} not work, and what needs ${one ? "it" : "them"} was skipped. The red ${one ? "row" : "rows"} below ${one ? "says" : "say"} why. Try again once; if that does not help, open Services and read the log there.`;
}

/** The engine's wait messages name its own steps ("timeout waiting for radarr health"): say what happened instead. */
export function detailText(r: { step: string; status: string; detail?: string }): string {
  const d = r.detail ?? "";
  // a step that waits for other services names them by their ids (src/wire/index.ts)
  if (r.status === "skipped")
    return d.replace(
      /^not healthy: (.+)$/,
      (_, ids: string) => `waits for ${ids.split(", ").map(serviceName).join(", ")}`,
    );
  if (r.status !== "failed") return d;
  return d
    .replace(/^timeout waiting for \S+ health\b/, "did not answer in time")
    .replace(/^timeout waiting for \S+ running\b/, "did not start in time");
}
