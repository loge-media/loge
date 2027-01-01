// Pulling an image: a second try for what passes, a plain word for Docker Hub's limit (#13).
import { describe, expect, it, vi } from "vitest";
import { type Docker, DockerError } from "../src/docker.ts";
import { pullProblem, registryOf } from "../src/offline.ts";
import { type Progress, PullProgress } from "../src/progress.ts";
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

  it("ends after the third try with what to do, and the registry's words", async () => {
    const r = await pulling([reset, reset, reset, reset]);
    expect(r.pulls).toBe(3);
    expect(r.error).toMatch(/^Docker got no connection to Docker Hub\. Check the internet connection /);
    expect(r.error).toContain(`Docker said: ${reset.message}`);
  });

  it("is told apart for a person: no address, no connection, a full disk, or the registry's own words", () => {
    const ref = "ghcr.io/example/app:1";
    for (const m of [
      'Get "https://ghcr.io/v2/": dial tcp: lookup ghcr.io on 127.0.0.53:53: server misbehaving',
      'failed to do request: Head "https://ghcr.io/v2/x": dial tcp: lookup ghcr.io: no such host',
      "dial tcp: lookup ghcr.io on 192.168.1.1:53: read udp 192.168.1.10:4000->192.168.1.1:53: i/o timeout",
    ])
      expect(pullProblem(ref, m), m).toMatch(/^Docker could not look up the address of ghcr\.io \(DNS\)\./);
    for (const m of [
      "dial tcp 192.0.2.1:443: connect: network is unreachable",
      "net/http: request canceled while waiting for connection (Client.Timeout exceeded while awaiting headers)",
      "net/http: TLS handshake timeout",
    ])
      expect(pullProblem(ref, m), m).toMatch(/^Docker got no connection to ghcr\.io\./);
    expect(pullProblem(ref, "write /usr/lib/x: no space left on device")).toMatch(/images is full/);
    expect(pullProblem(ref, "manifest unknown")).toBeUndefined();
    expect(pullProblem(ref, "received unexpected HTTP status: 503 Service Unavailable")).toBeUndefined();
  });

  it("knows the registry by its name", () => {
    expect(registryOf("caddy:2")).toBe("Docker Hub");
    expect(registryOf("example/app:1")).toBe("Docker Hub");
    expect(registryOf("localhost:5000/app:1")).toBe("localhost:5000");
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

it("adds up the images that load at the same time, and counts a layer they share once", () => {
  const told: Progress[] = [];
  const p = new PullProgress((x) => told.push(x));
  p.start("a:1");
  p.start("b:1");
  p.start("b:1"); // two services on one image
  p.layer("base", 100);
  p.layer("base", 40); // a second try starts it again
  p.layer("own", 7);
  p.ready("a:1");
  expect(told.at(-1)).toEqual({ stage: "images", ready: 1, total: 2, bytes: 107, loading: true });
  // Docker reports many times a second: the page hears less
  const before = told.length;
  for (let n = 200; n < 300; n++) p.layer("base", n);
  expect(told.length).toBe(before);
  p.ready("b:1");
  expect(told.at(-1)).toEqual({ stage: "images", ready: 2, total: 2, bytes: 306, loading: true });
});

it("says that data comes in, too, when Docker starts a layer again", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const told: Progress[] = [];
    const p = new PullProgress((x) => told.push(x));
    const layer = (bytes: number) => {
      vi.advanceTimersByTime(1_000);
      p.layer("big", bytes);
      return told.length;
    };
    const before = layer(900);
    expect(layer(10)).toBe(before + 1);
    expect(layer(20)).toBe(before + 2);
    expect(layer(20)).toBe(before + 2); // the same again is no news
    expect(told.at(-1)).toMatchObject({ bytes: 900 }); // the page never counts back
  } finally {
    vi.useRealTimers();
  }
});

it("says at once when no download is going any more: Docker then unpacks, and silence means nothing", () => {
  const told: Progress[] = [];
  const p = new PullProgress((x) => told.push(x));
  const loading = () => (told.at(-1) as { loading: boolean }).loading;
  p.start("a:1");
  expect(loading()).toBe(false); // nothing has begun: it waits for its turn
  p.layer("one", 10);
  p.layer("two", 10);
  expect(loading()).toBe(true);
  p.layer("one", 50, true);
  expect(loading()).toBe(true);
  p.layer("two", 10, true);
  expect(loading()).toBe(false);
  p.layer("three", 1);
  expect(loading()).toBe(true);
});
