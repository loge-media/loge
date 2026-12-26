// Pulling an image: a second try for what passes, a plain word for Docker Hub's limit (#13).
import { describe, expect, it } from "vitest";
import { type Docker, DockerError } from "../src/docker.ts";
import { ensureImage, pullErrorKind } from "../src/storage.ts";

const HUB =
  "toomanyrequests: You have reached your unauthenticated pull rate limit. https://www.docker.com/increase-rate-limit";

describe("a failed pull", () => {
  it("is told apart by what the registry says", () => {
    for (const m of [
      "net/http: TLS handshake timeout",
      "read tcp 172.17.0.2:443: connection reset by peer",
      "unexpected EOF",
      "received unexpected HTTP status: 503 Service Unavailable",
      "dial tcp: lookup ghcr.io: no such host",
      "Docker did not answer POST /images/create within 600 s",
      // ghcr.io's limit is one of seconds
      "error from registry: toomanyrequests: retry-after: 474.035µs, allowed: 44000/minute",
    ])
      expect(pullErrorKind(m), m).toBe("transient");
    for (const m of [
      HUB,
      "toomanyrequests: You have reached your pull rate limit. You may increase the limit by authenticating",
    ])
      expect(pullErrorKind(m), m).toBe("rate-limit");
    for (const m of [
      "manifest for example/app:1 not found: manifest unknown",
      "pull access denied for example/app, repository does not exist or may require 'docker login'",
      "unauthorized: authentication required",
      "no matching manifest for linux/arm/v7 in the manifest list entries",
      "failed to register layer: write /usr/lib/x: no space left on device",
    ])
      expect(pullErrorKind(m), m).toBe("final");
  });

  const pulling = async (errors: Error[]) => {
    let pulls = 0;
    const lines: string[] = [];
    const docker = {
      hasImage: async () => false,
      pull: async () => {
        const e = errors[pulls++];
        if (e) throw e;
      },
    } as unknown as Docker;
    const error = await ensureImage(docker, "example/app:1", (m) => lines.push(m), [1, 2]).then(
      () => undefined,
      (e: Error) => e.message,
    );
    return { pulls, lines, error };
  };
  const reset = new DockerError(200, "pull example/app:1: connection reset by peer");

  it("is tried again, and each new try is in the log", async () => {
    const r = await pulling([reset]);
    expect([r.pulls, r.error]).toEqual([2, undefined]);
    expect(r.lines).toEqual([
      "pull example/app:1",
      "pull example/app:1: connection reset by peer; trying again in 0.001 s",
    ]);
  });

  it("ends with the registry's words after the third try", async () => {
    const r = await pulling([reset, reset, reset, reset]);
    expect([r.pulls, r.error]).toEqual([3, reset.message]);
  });

  it("is not tried again when that changes nothing", async () => {
    const gone = await pulling([new DockerError(404, "pull example/app:1: manifest unknown")]);
    expect([gone.pulls, gone.error]).toEqual([1, "pull example/app:1: manifest unknown"]);
    const down = await pulling([new Error("cannot reach Docker")]);
    expect([down.pulls, down.error]).toEqual([1, "cannot reach Docker"]);
  });

  it("explains Docker Hub's limit after one try", async () => {
    const r = await pulling([new DockerError(500, `pull example/app:1: ${HUB}`)]);
    expect(r.pulls).toBe(1);
    expect(r.error).toMatch(/^Docker Hub allows only so many downloads without a login/);
    expect(r.error).toContain('"docker pull example/app:1" on the host');
    expect(r.error).toContain(HUB);
  });
});
