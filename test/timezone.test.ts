import { describe, expect, it } from "vitest";
import { parseConfig, timeZone, timeZoneProblem } from "../src/config.ts";

const base = { version: 1, storage: { media: "/m", downloads: "/m/dl" }, admin: { passwordFile: "/x" } };
const tz = (timezone?: string) => parseConfig(timezone === undefined ? base : { ...base, timezone }).timezone;

describe("timezone in loge.yaml", () => {
  it("keeps a known zone as written and defaults to Etc/UTC", () => {
    expect(tz("Europe/Zurich")).toBe("Europe/Zurich");
    expect(tz("Etc/UTC")).toBe("Etc/UTC");
    expect(tz("CET")).toBe("CET");
    expect(tz()).toBe("Etc/UTC");
  });

  it("fixes the case of a zone, since tzdata in the containers is case-sensitive", () => {
    expect(tz("europe/zurich")).toBe("Europe/Zurich");
    expect(tz("AMERICA/NEW_YORK")).toBe("America/New_York");
  });

  it("knows an unknown zone or an offset, and says what to use", () => {
    for (const bad of ["Europe/Zurch", "CET+1", "+01:00", "", "Europe/../Zurich"]) {
      expect(timeZone(bad)).toBeUndefined();
      expect(timeZoneProblem(bad)).toMatch(/^".*" is not a time zone; use a name like Europe\/Zurich/);
    }
    expect(timeZoneProblem("Europe/Zurich")).toBeUndefined();
  });

  it("still loads a file with an unknown zone, which older releases accepted, and leaves it as written", () => {
    for (const old of ["Europe/Zurch", "+01:00", ""]) expect(tz(old)).toBe(old);
  });
});
