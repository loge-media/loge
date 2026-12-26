// The history page's days (player/src/features/history/days.ts): by the calendar of the device. Runs in Europe/Zurich, whose
// clocks change, whatever the machine's own zone is.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { byDay } from "../player/src/features/history/days.ts";
import { translator } from "../player/src/i18n/translate.ts";
import type { HistoryEntry } from "../src/player/contracts.ts";

const zone = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "Europe/Zurich";
});
afterAll(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

let n = 0;
const entry = (at: string | null, id = `e${n++}`): HistoryEntry => ({
  ...{ id, person: { id: "a", name: "Anna" }, at: at === null ? null : Date.parse(at), timeKnown: true },
  ...{ finished: null, progress: null },
  item: {
    ...{ id: null, kind: "Movie", name: "Sintel", year: 2010 },
    ...{ seriesName: null, season: null, episode: null, poster: null },
  },
});
const labels = (now: string, lang: "de" | "en", ...at: (string | null)[]) =>
  byDay(
    at.map((a) => entry(a)),
    new Date(now),
    translator(lang),
  ).map((d) => `${d.label}: ${d.entries.length}`);

describe("the history by day", () => {
  it("today, yesterday, a day this year, one of another year, and none", () => {
    const at = ["2026-12-26T17:00:00Z", "2026-12-25T23:30:00Z", "2026-12-25T10:00:00Z", "2026-12-23T10:00:00Z"];
    expect(labels("2026-12-26T19:00:00Z", "de", ...at, "2025-12-24T10:00:00Z", null)).toEqual([
      "Heute: 2", // half past midnight here is today
      "Gestern: 1",
      "Mittwoch, 23. Dezember: 1",
      "Mittwoch, 24. Dezember 2025: 1",
      "Datum unbekannt: 1",
    ]);
    expect(labels("2026-12-26T19:00:00Z", "en", "2026-12-23T10:00:00Z")).toEqual(["Wednesday, December 23: 1"]);
  });

  it("yesterday stays yesterday over a change of the clocks", () => {
    // 25 October 2026 has 25 hours: shortly before midnight, 24 hours ago is still the same day
    expect(labels("2026-10-25T22:30:00Z", "de", "2026-10-24T21:00:00Z")).toEqual(["Gestern: 1"]);
    // 29 March 2026 has 23: half an hour after its end, 24 hours ago is the day before yesterday
    expect(labels("2026-03-29T22:30:00Z", "de", "2026-03-29T10:00:00Z", "2026-03-28T22:30:00Z")).toEqual([
      "Gestern: 1",
      "Samstag, 28. März: 1",
    ]);
  });

  it("shows an entry once that comes with two pages", () => {
    const twice = entry("2026-12-26T17:00:00Z", "same");
    expect(byDay([twice, twice], new Date("2026-12-26T19:00:00Z"), translator("en"))[0]?.entries).toHaveLength(1);
  });
});
