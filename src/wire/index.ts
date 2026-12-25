// Wiring: the active plugins' steps, in order. Each step checks first, then applies.
import type { Ctx, StepResult } from "../ctx.ts";
import { LockLostError } from "../lock.ts";
import { steps } from "../plugins/index.ts";

export async function wire(
  ctx: Ctx,
  present: ReadonlySet<string>,
  healthy: ReadonlySet<string>,
): Promise<StepResult[]> {
  const out: StepResult[] = [];
  for (const s of steps(ctx.config)) {
    if (!s.needs.every((n) => present.has(n))) continue;
    try {
      ctx.lockCheck?.(); // outside the try below: a lost lock ends the run, not just this step
    } catch (e) {
      if (e instanceof LockLostError) e.done.push(...out);
      throw e;
    }
    const missing = s.needs.filter((n) => !healthy.has(n));
    if (missing.length) {
      out.push({ service: s.service, step: s.step, status: "skipped", detail: `not healthy: ${missing.join(", ")}` });
      continue;
    }
    try {
      ctx.log(`${s.service}: ${s.step}`);
      const r = await s.run(ctx);
      out.push({ service: s.service, step: s.step, ...r });
    } catch (e) {
      out.push({ service: s.service, step: s.step, status: "failed", detail: (e as Error).message });
    }
  }
  return out;
}
