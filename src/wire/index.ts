// Wiring: the active plugins' steps, in order. Each step checks first, then applies.
import type { Ctx, StepResult } from "../ctx.ts";
import { HttpError, StopWaiting } from "../http.ts";
import { LockLostError } from "../lock.ts";
import { CHECK_NET, netProblem } from "../offline.ts";
import { steps } from "../plugins/index.ts";
import { serviceName } from "../plugins/meta.ts";
import { accountsOf } from "./household.ts";

const WAITS = "not healthy: ";

/**
 * Whether the step failed because the service that is down did not answer, not over what it asked for. An error of a
 * server or a wait that was too long can also come from another service the step needs: `alone` says there is none.
 */
function noAnswer(e: unknown, alone: boolean): boolean {
  if (e instanceof HttpError) return alone && e.status >= 500;
  if (e instanceof StopWaiting) return true;
  const { message } = e as Error;
  return (
    /fetch failed|is not running|is just starting/.test(message) ||
    (alone && /timeout|terminated|aborted/i.test(message))
  );
}

/** Whatever these ask for is on the internet: the others also pass on that another service did not answer them. */
const ONLINE = new Set(["aiostreams"]);

/**
 * A failed step in words, when nothing but the network was in the way: the service answered and could not reach the
 * internet itself, or Loge got no answer from the service. fetch() says "fetch failed" for both.
 */
export function inWords(e: unknown, service: string, needs: string[]): string {
  const { message, cause } = e as Error;
  if (e instanceof HttpError && ONLINE.has(service) && netProblem(message))
    return `${serviceName(service)} could not reach an address on the internet. ${CHECK_NET}, then try again; the other side may also be down for the moment. It said: ${message}`;
  if (message !== "fetch failed") return message;
  const names = new Intl.ListFormat("en", { type: "disjunction" }).format(needs.map(serviceName));
  const why = cause instanceof Error && cause.message ? `${message}: ${cause.message}` : message;
  return `Loge got no answer from ${names || serviceName(service)}. It may still be starting: try again in a minute (${why})`;
}

/**
 * `look` says how a service is after a step that needs it has failed: its "health" row. If that failed, the service is
 * the cause: its row is added to the result, and the steps that need it are skipped instead of failing one by one.
 */
export async function wire(
  ctx: Ctx,
  present: ReadonlySet<string>,
  healthy: ReadonlySet<string>,
  look?: (service: string) => Promise<StepResult>,
): Promise<StepResult[]> {
  const out: StepResult[] = [];
  const up = new Set(healthy);
  // No profiles at all in loge.yaml, as in one from before there were any, but accounts made for some: like an empty
  // list, so that they are switched off.
  const former = !ctx.config.profiles && Object.keys(accountsOf(ctx.store)).length > 0;
  for (const s of steps(former ? { ...ctx.config, profiles: [] } : ctx.config)) {
    if (!s.needs.every((n) => present.has(n))) continue;
    try {
      ctx.lockCheck?.(); // outside the try below: a lost lock ends the run, not just this step
    } catch (e) {
      if (e instanceof LockLostError) e.done.push(...out);
      throw e;
    }
    const waits = () => {
      const missing = s.needs.filter((n) => !up.has(n));
      if (missing.length)
        out.push({ service: s.service, step: s.step, status: "skipped", detail: `${WAITS}${missing.join(", ")}` });
      return missing.length > 0;
    };
    if (waits()) continue;
    try {
      ctx.log(`${s.service}: ${s.step}`);
      const r = await s.run(ctx);
      out.push({ service: s.service, step: s.step, ...r });
    } catch (e) {
      const { message } = e as Error;
      if (look)
        for (const row of await Promise.all(s.needs.map(look))) {
          if (row.status !== "failed") continue;
          up.delete(row.service);
          out.push(row);
          ctx.log(`${s.service}: ${s.step}: ${message}; ${row.detail}`);
        }
      if (
        noAnswer(
          e,
          s.needs.every((n) => !up.has(n)),
        ) &&
        waits()
      )
        continue;
      out.push({ service: s.service, step: s.step, status: "failed", detail: inWords(e, s.service, s.needs) });
    }
  }
  return out;
}

/**
 * One row for one cause: a service that stopped working during the wiring has one "health" row, the later one, and the
 * row of a service that does not work says how many steps were skipped over it.
 */
export function oneCause(results: StepResult[]): StepResult[] {
  const health = new Map(results.filter((r) => r.step === "health").map((r) => [r.service, r]));
  const out: StepResult[] = [];
  for (const r of results) {
    if (r.step !== "health") {
      out.push(r);
      continue;
    }
    const last = health.get(r.service);
    if (!last) continue; // already there
    health.delete(r.service);
    const n = results.filter(
      (x) =>
        x.status === "skipped" &&
        x.detail?.startsWith(WAITS) &&
        x.detail.slice(WAITS.length).split(", ").includes(r.service),
    ).length;
    if (last.status !== "failed" || !n) {
      out.push(last);
      continue;
    }
    const [why, ...log] = (last.detail ?? "does not answer").split(" | log: ");
    const skipped = n === 1 ? "1 step that needs it was skipped" : `${n} steps that need it were skipped`;
    out.push({ ...last, detail: [`${why}; ${skipped}`, ...log].join(" | log: ") });
  }
  return out;
}
