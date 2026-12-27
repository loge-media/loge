// A host port that is taken when a container starts. The messages are what Docker 24.0.2, 28.0.4 and 29.10.2 really say.
import { describe, expect, it, vi } from "vitest";
import type { ContainerSummary, Docker } from "../src/docker.ts";
import { startAgain } from "../src/networks.ts";
import { busyPort, startWhenFree } from "../src/ports.ts";
import { portHint } from "../src/reconcile.ts";

const START = "POST /containers/abc/start: 500 ";
const ENDPOINT = "driver failed programming external connectivity on endpoint loge-caddy (f00): ";
const taken = {
  "24": `${START}${ENDPOINT}Error starting userland proxy: listen tcp4 127.0.0.1:48096: bind: address already in use`,
  "28.0": `${START}failed to set up container networking: ${ENDPOINT}failed to bind host port for 127.0.0.1:48096:172.18.0.2:80/tcp: address already in use`,
  "29": `${START}failed to set up container networking: ${ENDPOINT}failed to bind host port 127.0.0.1:48096/tcp: address already in use`,
};
const LOW = taken["29"].replace("127.0.0.1:48096", "0.0.0.0:8096");
const ALLOCATED = `${START}${ENDPOINT}Bind for 127.0.0.1:48096 failed: port is already allocated`;

/** Refuses the first `times` starts with `error`. */
function docker(error: string, times = Number.POSITIVE_INFINITY) {
  const calls: string[] = [];
  const d = {
    start: async (id: string) => {
      calls.push(`start ${id}`);
      if (calls.length <= times) throw new Error(error);
    },
    call: async (_m: string, path: string) => void calls.push(path),
  };
  return { docker: d as unknown as Docker, calls };
}

describe("the port in Docker's start error", () => {
  it.each(Object.entries(taken))("is found in the words of Docker %s", (_, error) => {
    expect(busyPort(error)).toBe(48096);
  });

  it("is found on every address, also IPv6", () => {
    expect(busyPort(LOW)).toBe(8096);
    expect(busyPort(LOW.replace("0.0.0.0:", "[::]:"))).toBe(8096);
    expect(busyPort(ALLOCATED)).toBe(48096);
  });

  it("is said first, with a command that also shows connections for a port they can have", () => {
    const none: ContainerSummary[] = [];
    expect(portHint(taken["29"], none)).toMatch(/^Port 48096 on this host is already in use by a program/);
    expect(portHint(taken["29"], none)).toContain("ss -tanp 'sport = :48096'");
    expect(portHint(LOW, none)).toContain("ss -ltnp 'sport = :8096'");
  });
});

describe("starting a container whose port a connection may hold", () => {
  it.each(Object.entries(taken))("tries again until the port is free (Docker %s)", async (_, error) => {
    const { docker: d, calls } = docker(error, 3);
    const log: string[] = [];
    await startWhenFree(d, "c", (m) => log.push(m), 5000, 1);
    expect(calls).toHaveLength(4);
    expect(log).toEqual([expect.stringMatching(/^port 48096 on this host is taken.*trying again for up to 5 s$/)]);
  });

  it("gives up with Docker's error when the port stays taken", async () => {
    const { docker: d, calls } = docker(taken["29"]);
    await expect(startWhenFree(d, "c", () => {}, 30, 5)).rejects.toThrow(taken["29"]);
    expect(calls.length).toBeGreaterThan(1);
  });

  it.each([
    ["a port no outgoing connection gets", LOW],
    ["a port another container has", ALLOCATED],
    ["another error", `${START}network proxy not found`],
  ])("does not wait for %s", async (_, error) => {
    const { docker: d, calls } = docker(error);
    await expect(startWhenFree(d, "c", () => {}, 5000, 1)).rejects.toThrow(error);
    expect(calls).toHaveLength(1);
  });

  it("does not take the container off its networks because of a port", async () => {
    const { docker: d, calls } = docker(LOW);
    await expect(startAgain(d, "c", [{ network: "proxy", config: {} }] as never)).rejects.toThrow(LOW);
    expect(calls.filter((c) => c.endsWith("/disconnect"))).toEqual([]);
  });

  // Docker 29 before 29.10: the refused start takes the container off its network, and the next one works without it (#199)
  it("puts it back on its networks before the next start", async () => {
    const on: Record<string, unknown> = { loge: {}, proxy: {} };
    const started: string[][] = [];
    const d = {
      start: async () => {
        started.push(Object.keys(on).sort());
        if (started.length > 2) return;
        delete on.loge;
        throw new Error(taken["29"]);
      },
      call: async (method: string, path: string, body?: { EndpointConfig: unknown }) => {
        if (method === "GET") return { Id: "c", NetworkSettings: { Networks: { ...on } } };
        on[path.split("/")[2] as string] = body?.EndpointConfig;
      },
    } as unknown as Docker;
    vi.useFakeTimers();
    const own = { network: "loge", config: { Aliases: ["app"] } };
    const run = startAgain(d, "c", [], () => {}, [own, { network: "proxy", config: {} }]);
    await vi.advanceTimersByTimeAsync(5000);
    vi.useRealTimers();
    expect(await run).toEqual([]);
    expect(started).toEqual(Array(3).fill(["loge", "proxy"]));
    expect(on).toEqual({ loge: own.config, proxy: {} });
  });
});
