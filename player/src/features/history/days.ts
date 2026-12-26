// The history's entries by day, in this device's time zone. Pure, for the tests.
import type { HistoryEntry } from "../../../../src/player/contracts.ts";
import type { Translator } from "../../i18n/translate.ts";

export interface Day {
  key: string;
  label: string;
  entries: HistoryEntry[];
}

const keyOf = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

function labelOf(d: Date, now: Date, { t, lang }: Translator): string {
  if (keyOf(d) === keyOf(now)) return t("history.today");
  // by the calendar: a day with a clock change does not have 24 hours
  if (keyOf(d) === keyOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return t("history.yesterday");
  return new Intl.DateTimeFormat(lang, {
    weekday: "long",
    day: "numeric",
    month: "long",
    ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  }).format(d);
}

/** In the order they come in, newest first; the ones without a date are a group of their own. */
export function byDay(entries: readonly HistoryEntry[], now: Date, tr: Translator): Day[] {
  const days = new Map<string, Day>();
  const seen = new Set<string>();
  for (const e of entries) {
    // the list may move between two pages
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    const date = e.at === null ? null : new Date(e.at);
    const key = date ? keyOf(date) : "none";
    const day = days.get(key) ?? {
      key,
      label: date ? labelOf(date, now, tr) : tr.t("history.noDate"),
      entries: [],
    };
    day.entries.push(e);
    days.set(key, day);
  }
  return [...days.values()];
}
