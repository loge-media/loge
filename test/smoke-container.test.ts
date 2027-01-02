import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { containerEnded, freePort, waitForStart } from "../scripts/smoke-container.ts";

// a `docker` that answers `inspect` with $STATE, or fails without it, as for a container that is not there
const bin = mkdtempSync(join(tmpdir(), "loge-smoke-"));
writeFileSync(
  join(bin, "docker"),
  '#!/bin/sh\n[ -n "$STATE" ] || { echo "No such object" >&2; exit 1; }\necho "$STATE"\n',
);
chmodSync(join(bin, "docker"), 0o755);
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(bin, { recursive: true, force: true });
});

it.each([
  ["running 0", undefined],
  ["created 0", undefined],
  ["exited 137", "it is exited, exit code 137"],
  ["dead 1", "it is dead, exit code 1"],
  ["", "the container is gone"],
])("tells from docker's state %j whether the container has ended", (state, want) => {
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  vi.stubEnv("STATE", state);
  expect(containerEnded("abc")).toBe(want);
});

it("hands out a port that one can listen on", async () => {
  const port = await freePort();
  expect(port).toBeGreaterThan(0);
  const server = createServer();
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(port, ok);
  });
  await new Promise((ok) => server.close(ok));
});

it("returns the first answer", async () => {
  let tries = 0;
  const answer = await waitForStart({
    what: "the service",
    ms: 5_000,
    pause: 1,
    ready: async () => (++tries < 3 ? undefined : "up"),
    ended: () => undefined,
  });
  expect(answer).toBe("up");
  expect(tries).toBe(3);
});

it("stops at once when the container has ended, with the reason, and does not try again", async () => {
  let tries = 0;
  let checks = 0;
  const start = Date.now();
  await expect(
    waitForStart({
      what: "the service",
      ms: 60_000,
      pause: 1,
      ready: async () => {
        tries++;
        return undefined;
      },
      ended: () => (++checks > 2 ? "it is exited, exit code 137" : undefined),
    }),
  ).rejects.toThrow("the service ended while starting: it is exited, exit code 137");
  expect(tries).toBe(2);
  expect(Date.now() - start).toBeLessThan(5_000);
});

it("gives up after its time when nothing answers", async () => {
  await expect(
    waitForStart({ what: "the service", ms: 50, pause: 5, ready: async () => undefined, ended: () => undefined }),
  ).rejects.toThrow("the service did not start within 0.05 s");
});
