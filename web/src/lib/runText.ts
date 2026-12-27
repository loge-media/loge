// A run's rows in words. The engine names its steps for itself ("health", "container"); a person reads what was done.

import { serviceName } from "../../../src/plugins/meta.ts";

const STEPS: Record<string, string> = {
  health: "starts and answers",
  container: "container",
  adopt: "your own container",
  version: "Docker version",
  cleanup: "clean up",
};
const STATUS: Record<string, string> = { ok: "ok", done: "changed", failed: "failed", skipped: "skipped" };

export const stepText = (step: string) => STEPS[step] ?? step;
export const statusText = (status: string) => STATUS[status] ?? status;

/** What to do about a failed Apply. A service that does not run is the cause of all that was skipped over it. */
export function failedText(results: { service: string; step: string; status: string }[]): string {
  const down = results.filter((r) => r.status === "failed" && r.step === "health").map((r) => serviceName(r.service));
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
