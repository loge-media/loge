import { describe, expect, it } from "vitest";
import { diagnose, lowerBitrate, type StallFacts } from "../player/src/features/player/diagnose.ts";
import { LOWER_BITRATES, MAX_BITRATE } from "../src/player/device-profile.ts";

const base: StallFacts = {
  online: true,
  bitrate: 20_000_000,
  bandwidth: null,
  fillRate: null,
  remote: false,
  server: undefined,
};

describe("stall diagnosis", () => {
  it("names the device when it is offline", () => {
    expect(diagnose({ ...base, online: false })).toMatchObject({ cause: "offline", lower: false, other: false });
  });

  it("names the server when its encoder runs below real time, with the speed and hardware flag", () => {
    const d = diagnose({ ...base, server: { speed: 0.6, videoDirect: false, hardware: false } });
    expect(d).toMatchObject({
      cause: "server",
      reason: "server-slow",
      speed: 0.6,
      hardware: false,
      lower: true,
      other: true,
    });
  });

  it("names the source when the video is only copied and still too slow", () => {
    const d = diagnose({ ...base, server: { speed: 0.5, videoDirect: true, hardware: false } });
    expect(d).toMatchObject({ cause: "source", reason: "source-slow-to-server", lower: false, other: true });
  });

  it("names the connection when the measured bandwidth is below what the stream needs", () => {
    const d = diagnose({ ...base, bandwidth: 6_000_000, server: null });
    expect(d).toMatchObject({ cause: "device", reason: "device-bandwidth", bandwidth: 6_000_000, lower: true });
  });

  it("names the connection when the buffer fills slowly while the server keeps up", () => {
    const d = diagnose({ ...base, fillRate: 0.4, server: { speed: 2, videoDirect: false, hardware: true } });
    expect(d).toMatchObject({ cause: "device", reason: "device-fill" });
  });

  it("names a remote source played straight through when the device receives enough", () => {
    const d = diagnose({ ...base, remote: true, bandwidth: 80_000_000, fillRate: 0.5, server: null });
    expect(d).toMatchObject({ cause: "source", reason: "source-slow", other: true, lower: false });
  });

  it("says nothing specific when everything looks fine", () => {
    expect(diagnose({ ...base, server: null, fillRate: 1.2 })).toMatchObject({ cause: "unknown", other: true });
  });
});

describe("lower quality", () => {
  it("steps below what the stream needs now, and stops at the bottom", () => {
    expect(lowerBitrate(LOWER_BITRATES, MAX_BITRATE, 40_000_000)).toBe(20_000_000);
    expect(lowerBitrate(LOWER_BITRATES, 20_000_000, 18_000_000)).toBe(8_000_000);
    expect(lowerBitrate(LOWER_BITRATES, MAX_BITRATE, null)).toBe(20_000_000);
    expect(lowerBitrate(LOWER_BITRATES, 2_000_000, 1_900_000)).toBeNull();
  });
});
