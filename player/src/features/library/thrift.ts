// How much may be loaded before anybody asked for it. An app that knows more about the line than the page does can put its
// own module in the place of this one.
import { useLine } from "../player/line.ts";

/** `nothing`, the lists alone (a few kilobytes each), or their first covers as well. */
export type Budget = "nothing" | "lists" | "covers";

/** What Chromium says about the line; Safari and Firefox say nothing. */
export interface Connection {
  saveData?: boolean;
  type?: string;
  effectiveType?: string;
}

/** Below this the covers of the page somebody is looking at need the whole line. */
const SLOW_BPS = 4_000_000;

export function budgetFor(connection: Connection | undefined, bps: number | null): Budget {
  if (connection?.saveData || /2g$/.test(connection?.effectiveType ?? "")) return "nothing";
  if (connection?.type === "cellular" || connection?.effectiveType === "3g") return "lists";
  return bps !== null && bps < SLOW_BPS ? "lists" : "covers";
}

export const budget = (): Budget =>
  budgetFor((navigator as { connection?: Connection }).connection, useLine.getState().bps);
