import { describe, expect, it } from "vitest";
import { diagnose, type StallFacts, wholeLine } from "../player/src/features/player/diagnose.ts";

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

  it("says that the server is away, whatever else was measured, and offers no other version", () => {
    const facts = { ...base, bandwidth: 1_000_000, fillRate: 0, away: true };
    expect(diagnose(facts)).toMatchObject({ cause: "away", reason: "server-away", lower: false, other: false });
    // this device without a network cannot know about the server
    expect(diagnose({ ...facts, online: false })).toMatchObject({ cause: "offline" });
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

  it("names the server for a stream, too, when it converts without hardware", () => {
    const server = { speed: 0.6, videoDirect: false, hardware: false };
    expect(diagnose({ ...base, remote: true, server })).toMatchObject({ cause: "server", reason: "server-slow" });
    // hardware is quick: when it still waits, then for the file
    expect(diagnose({ ...base, remote: true, server: { ...server, hardware: true } })).toMatchObject({
      reason: "source-slow-to-server",
      lower: false,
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

  it("names a slow line for a stream that is passed on as it is, and offers a lower quality", () => {
    // was: "the source is slow", without a lower quality
    const d = diagnose({ ...base, remote: true, bandwidth: 3_000_000, fillRate: 0.2, server: null });
    expect(d).toMatchObject({ cause: "device", reason: "device-bandwidth", lower: true, other: true });
  });

  it("names the source of a stream only when the line is known to have room", () => {
    const facts = { ...base, remote: true, fillRate: 0.5, server: null };
    expect(diagnose({ ...facts, bandwidth: 80_000_000 })).toMatchObject({
      cause: "source",
      reason: "source-slow",
      other: true,
      lower: false,
    });
    expect(diagnose(facts)).toMatchObject({ cause: "unknown", reason: "device-or-source", lower: true, other: true });
  });

  it("says nothing specific when everything looks fine", () => {
    expect(diagnose({ ...base, server: null, fillRate: 1.2 })).toMatchObject({ cause: "unknown", other: true });
  });

  it("adds what the waiting film took of the line while it was timed", () => {
    expect(wholeLine(2_000_000, 0.5, 4_000_000)).toBe(4_000_000);
    expect(wholeLine(2_000_000, null, null)).toBe(2_000_000);
    expect(wholeLine(null, 1, 4_000_000)).toBeNull();
  });
});
