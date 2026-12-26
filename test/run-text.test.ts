// What the run's result table shows instead of the engine's own step names.
import { describe, expect, it } from "vitest";
import { HOST_PLACEHOLDER, shownHost } from "../web/src/lib/host.ts";
import { detailText, statusText, stepText } from "../web/src/lib/runText.ts";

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
