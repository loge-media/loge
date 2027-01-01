// What the run's result table shows instead of the engine's own step names.
import { describe, expect, it } from "vitest";
import { pullProblem } from "../src/offline.ts";
import { HOST_PLACEHOLDER, shownHost } from "../web/src/lib/host.ts";
import { detailText, failedText, progressText, statusText, stepText } from "../web/src/lib/runText.ts";

describe("a run's rows in words", () => {
  it("names the engine's steps for a person and leaves the wiring steps' own texts alone", () => {
    expect(stepText("health")).toBe("starts and answers");
    expect(stepText("container")).toBe("container");
    expect(stepText("admin + debrid + paths")).toBe("admin + debrid + paths");
    expect(statusText("done")).toBe("changed");
    expect(statusText("failed")).toBe("failed");
  });

  it("says what happened when a service did not come up", () => {
    const row = {
      step: "health",
      status: "failed",
      detail: "timeout waiting for radarr health (fetch failed) | log: x",
    };
    expect(detailText(row)).toBe("did not answer in time (fetch failed) | log: x");
    expect(detailText({ step: "health", status: "failed", detail: "timeout waiting for recyclarr running" })).toBe(
      "did not start in time",
    );
    expect(detailText({ step: "health", status: "ok", detail: "12 s" })).toBe("12 s");
  });

  it("says what a run does now", () => {
    expect(progressText({ stage: "images", ready: 3, total: 12, bytes: 1_440_000_000, loading: true })).toMatch(
      /^Downloading the services: 3 of 12 ready, about 1\.4 GB so far\./,
    );
    expect(progressText({ stage: "images", ready: 0, total: 1, bytes: 0, loading: false })).toContain(
      "0 of 1 ready. Depending",
    );
    expect(progressText({ stage: "health" })).toBe("Waiting until every service answers.");
  });

  it("sends a person without internet to the connection, not to a service's log", () => {
    const why = pullProblem("ghcr.io/example/app:1", "dial tcp: lookup ghcr.io: no such host");
    const row = { service: "radarr", step: "container", status: "failed", detail: `${why} Docker said: x` };
    const down = { service: "seerr", step: "health", status: "failed", detail: "did not answer" };
    const text = failedText([row, down]);
    expect(text).toMatch(/Check the internet connection, then try again/);
    expect(text).not.toContain("log");
    // a missing media folder comes first: then nothing else was tried
    expect(failedText([row, { service: "storage", step: "x", status: "failed" }])).toContain("media folder");
  });

  it("names the services a step waited for by what they do", () => {
    expect(detailText({ step: "apps", status: "skipped", detail: "not healthy: radarr, bazarr" })).toBe(
      "waits for Film downloads (Radarr), Subtitles (Bazarr)",
    );
  });
});

describe("the address the pages show for this server", () => {
  it("is the browser's, except on the server itself, where a TV needs the LAN address", () => {
    expect(shownHost("nas.lan", "192.168.1.20")).toBe("nas.lan");
    expect(shownHost("127.0.0.1", "192.168.1.20")).toBe("192.168.1.20");
    expect(shownHost("localhost", "192.168.1.20")).toBe("192.168.1.20");
    expect(shownHost("localhost", null)).toBeNull();
    expect(HOST_PLACEHOLDER).not.toMatch(/127\.0\.0\.1|localhost/);
  });
});
