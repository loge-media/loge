// A run's rows in words. The engine names its steps for itself ("health", "container"); a person reads what was done.

import { serviceName } from "../../../src/plugins/meta.ts";

const STEPS: Record<string, string> = {
  health: "starts and answers",
  container: "container",
  port: "port",
  adopt: "your own container",
  version: "Docker version",
  cleanup: "clean up",
};
const STATUS: Record<string, string> = { ok: "ok", done: "changed", failed: "failed", skipped: "skipped" };

export const stepText = (step: string) => STEPS[step] ?? step;
export const statusText = (status: string) => STATUS[status] ?? status;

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
