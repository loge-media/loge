import type { StepResult } from "./ctx.ts";

const MARK: Record<StepResult["status"], string> = { done: "done", ok: "ok", failed: "FAILED", skipped: "skipped" };

/** Print the status table; returns the number of failed steps. */
export function report(results: StepResult[], seconds: number): number {
  const rows = results.map((r) => [
    r.service,
    r.step,
    MARK[r.status],
    (r.detail ?? "").replace(/\s+/g, " ").slice(0, 160),
  ]);
  const head = ["service", "step", "status", "detail"];
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) => r.map((c, i) => (i === 3 ? c : c.padEnd(w[i] ?? 0))).join("  ");
  console.log(`\n${line(head)}\n${w.map((n) => "-".repeat(Math.min(n, 40))).join("  ")}`);
  for (const r of rows) console.log(line(r));
  const failed = results.filter((r) => r.status === "failed").length;
  const changed = results.filter((r) => r.status === "done").length;
  console.log(
    `\n${failed ? `${failed} failed` : "all green"}, ${changed} changed, ${results.length - failed - changed} unchanged/skipped — ${Math.round(seconds)} s`,
  );
  return failed;
}
