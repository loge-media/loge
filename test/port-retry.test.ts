// A container of Loge's own that Docker could not start after a restart because its port was taken (#166).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { type Service, specHash } from "../src/catalog.ts";
import { type Config, loadConfig } from "../src/config.ts";
import { Secrets } from "../src/ctx.ts";
import type { ContainerSummary, Docker } from "../src/docker.ts";
import { acquireRunLock, lockHolder } from "../src/lock.ts";
import { services } from "../src/plugins/index.ts";
import { keepPortsRetried, type PortRetry, retryPorts, TRIES } from "../src/port-retry.ts";
import { Store } from "../src/secrets.ts";
import { type Plan, writePlan } from "../src/update.ts";

// what Docker 29 stores in State.Error and answers to a start
const TAKEN =
  "failed to set up container networking: driver failed programming external connectivity on endpoint loge-caddy (f00): failed to bind host port 127.0.0.1:48096/tcp: address already in use";

let dir: string;
let log: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loge-retry-"));
  log = [];
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const yaml = (extra: Record<string, unknown> = {}) =>
  writeFileSync(
    join(dir, "loge.yaml"),
    stringify({
      version: 1,
      mode: "download",
      storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
      admin: { passwordFile: join(dir, "password") },
      plugins: ["core", "downloads"],
      ...extra,
    }),
  );
const ctxOf = async (_: string, config: Config) => ({ config, secrets: new Secrets(new Store(dir), config) });

interface Down {
  state?: string;
  error?: string;
  labels?: Record<string, string>;
  name?: string;
  /** its networks with their aliases; Docker 29 before 29.10 takes it off when it refuses the start (#199) */
  networks?: Record<string, { Aliases?: string[] }>;
}

/** Containers as Docker shows them; a start fails with the errors given, one after the other, and then works. */
function fake(list: Record<string, Down>, failing: string[] = []) {
  const starts: string[] = [];
  const at = (id: string) => list[id] as Down;
  const docker = {
    listContainers: async () =>
      Object.entries(list).map(
        ([id, c]) =>
          ({
            Id: id,
            Names: [`/${c.name ?? `loge-${id}`}`],
            State: c.state ?? "exited",
            Labels: c.labels ?? {},
          }) as ContainerSummary,
      ),
    inspect: async (id: string) => ({ Id: id, State: { Status: at(id).state ?? "exited", Error: at(id).error ?? "" } }),
    call: async (method: string, path: string, body?: { Container: string; EndpointConfig: object }) => {
      const [, , name] = path.split("/") as [string, string, string];
      if (method === "GET") return { Id: name, NetworkSettings: { Networks: { ...at(name).networks } } };
      const c = at(body?.Container as string);
      c.networks = { ...c.networks, [name]: body?.EndpointConfig ?? {} };
    },
    start: async (id: string) => {
      starts.push(id);
      const error = failing.shift();
      if (error) at(id).networks = {};
      else if (!at(id).networks?.loge) throw new Error(`${id} would run without a network`);
      if (error) throw new Error(`POST /containers/${id}/start: 500 ${error}`);
      at(id).state = "running";
      at(id).error = "";
    },
  };
  return { docker: docker as unknown as Docker, starts, list };
}

/** The labels Apply gives the container of this service. */
async function labels(id: string): Promise<Record<string, string>> {
  const ctx = await ctxOf(dir, loadConfig(join(dir, "loge.yaml")));
  const svc = services(ctx.config, ctx.secrets).find((s) => s.id === id) as Service;
  return { "loge.managed": "true", "loge.service": id, "loge.spec-hash": specHash(svc) };
}

const look = (docker: Docker, tries = new Map<string, number>(), more: Partial<PortRetry> = {}) =>
  retryPorts({ docker, dataDir: dir, engineBusy: () => false, log: (m) => log.push(m), ctxOf, ...more }, tries);

describe("a container Docker could not start because its port was taken", () => {
  it("is started again, said once, and the run lock is free afterwards", async () => {
    yaml();
    const { docker, starts } = fake({ jellyfin: { error: TAKEN, labels: await labels("jellyfin") } });
    await look(docker);
    await look(docker);
    expect(starts).toEqual(["jellyfin"]);
    expect(log).toEqual([
      "jellyfin: started again; Docker could not start it because port 48096 on this host was taken",
    ]);
    expect(lockHolder(dir)).toBeUndefined();
  });

  it("is tried once a look while the port stays taken, then left with the way out", async () => {
    yaml();
    const { docker, starts } = fake(
      { jellyfin: { error: TAKEN, labels: await labels("jellyfin") } },
      Array(50).fill(TAKEN),
    );
    const tries = new Map<string, number>();
    for (let i = 0; i < TRIES + 5; i++) await look(docker, tries);
    expect(starts).toHaveLength(TRIES);
    expect(log).toEqual([
      expect.stringMatching(/^jellyfin: not started, port 48096 on this host is taken; trying again every minute/),
      expect.stringMatching(/^jellyfin: still not started after 10 tries\. Port 48096 .* run Apply again\.$/),
    ]);
  });

  it("is on Loge's network under its name again when it starts, although Docker took it off", async () => {
    yaml();
    const { docker, list } = fake(
      { jellyfin: { error: TAKEN, labels: await labels("jellyfin"), networks: {} } },
      Array(2).fill(TAKEN),
    );
    for (let i = 0; i < 3; i++) await look(docker, new Map());
    expect(list.jellyfin).toMatchObject({ state: "running", networks: { loge: { Aliases: ["jellyfin"] } } });
  });

  it("gets all tries again after it ran in between", async () => {
    yaml();
    const f = fake({ jellyfin: { error: TAKEN, labels: await labels("jellyfin") } });
    const tries = new Map([["jellyfin", TRIES]]);
    await look(f.docker, tries);
    expect(f.starts).toEqual([]);
    Object.assign(f.list.jellyfin as Down, { state: "running", error: "" });
    await look(f.docker, tries);
    Object.assign(f.list.jellyfin as Down, { state: "exited", error: TAKEN });
    await look(f.docker, tries);
    expect(f.starts).toEqual(["jellyfin"]);
  });

  it("is not tried again when it fails for another reason", async () => {
    yaml();
    const { docker, starts } = fake({ jellyfin: { error: TAKEN, labels: await labels("jellyfin") } }, [
      "no such device",
    ]);
    const tries = new Map<string, number>();
    await look(docker, tries);
    await look(docker, tries);
    expect(starts).toHaveLength(1);
    expect(log).toEqual([expect.stringMatching(/^jellyfin: does not start: .*no such device$/)]);
  });
});

describe("what stays as it is", () => {
  it.each<[string, (own: Record<string, string>) => Down]>([
    ["stopped by the user or by a switched-off plugin", (own) => ({ labels: own })],
    ["crashed by itself", (own) => ({ error: "OCI runtime create failed: exec format error", labels: own })],
    ["running", (own) => ({ state: "running", labels: own })],
    ["restarting under Docker's own care", (own) => ({ state: "restarting", error: TAKEN, labels: own })],
    ["never started: Apply prepares its files first", (own) => ({ state: "created", error: TAKEN, labels: own })],
    ["made for other settings", (own) => ({ error: TAKEN, labels: { ...own, "loge.spec-hash": "0000" } })],
    ["the previous one, renamed", (own) => ({ error: TAKEN, labels: own, name: "loge-jellyfin-old" })],
  ])("%s", async (_, down) => {
    yaml();
    const { docker, starts } = fake({ jellyfin: down(await labels("jellyfin")) });
    await look(docker);
    expect(starts).toEqual([]);
    expect(log).toEqual([]);
  });

  it("a service whose plugin was switched off", async () => {
    yaml();
    const own = await labels("radarr");
    yaml({ plugins: ["core"], mode: "streaming" });
    const { docker, starts } = fake({ radarr: { error: TAKEN, labels: own } });
    await look(docker);
    expect(starts).toEqual([]);
  });

  it("an adopted service: neither the user's container nor the one Loge had before", async () => {
    yaml();
    const own = await labels("jellyfin");
    yaml({ adopt: { jellyfin: { container: "my-jellyfin", apiKeyFile: join(dir, "key") } } });
    // without the label Docker does not even list the user's one; it is here in case somebody adds the label
    const { docker, starts } = fake({
      jellyfin: { error: TAKEN, labels: own },
      theirs: { error: TAKEN, labels: { "loge.managed": "true" }, name: "my-jellyfin" },
    });
    await look(docker);
    expect(starts).toEqual([]);
  });
});

describe("nothing is started", () => {
  const down = async () => {
    yaml();
    return fake({ jellyfin: { error: TAKEN, labels: await labels("jellyfin") } });
  };
  const plan = (p: Partial<Plan>) =>
    writePlan(dir, {
      kind: "update",
      from: "0.1.0",
      to: "0.2.0",
      fromImage: "a",
      toImage: "b",
      container: "loge",
      backup: "b1",
      status: "swapping",
      log: [],
      at: new Date().toISOString(),
      ...p,
    });

  it("while the run lock is held, and it is afterwards", async () => {
    const { docker, starts } = await down();
    const lock = acquireRunLock(dir, "cli apply");
    const tries = new Map<string, number>();
    await look(docker, tries);
    expect(starts).toEqual([]);
    expect(lockHolder(dir)?.owner).toBe("cli apply");
    lock.release();
    await look(docker, tries);
    expect(starts).toEqual(["jellyfin"]);
  });

  it("when a run takes the lock while the look is under way", async () => {
    const { docker, starts } = await down();
    let lock: ReturnType<typeof acquireRunLock> | undefined;
    await look(docker, undefined, {
      ctxOf: async (d, config) => {
        lock = acquireRunLock(dir, "job favourites");
        return ctxOf(d, config);
      },
    });
    expect(starts).toEqual([]);
    expect(lockHolder(dir)?.owner).toBe("job favourites");
    lock?.release();
  });

  it("when an Apply came and went meanwhile and the container is down on purpose now", async () => {
    const f = await down();
    await look(f.docker, undefined, {
      ctxOf: async (d, config) => {
        (f.list.jellyfin as Down).error = "";
        return ctxOf(d, config);
      },
    });
    expect(f.starts).toEqual([]);
  });

  it("while a run or an update of the panel is under way", async () => {
    const { docker, starts } = await down();
    await look(docker, undefined, { engineBusy: () => true });
    expect(starts).toEqual([]);
  });

  it.each<[string, Partial<Plan>, number]>([
    ["during an update", { status: "swapping" }, 0],
    ["before the services follow it", { status: "applying" }, 0],
    ["during a rollback", { kind: "rollback", status: "swapping" }, 0],
    ["but it is after one that ended", { status: "done", done: new Date().toISOString() }, 1],
  ])("%s", async (_, p, n) => {
    const { docker, starts } = await down();
    plan(p);
    await look(docker);
    expect(starts).toHaveLength(n);
  });

  it("before Loge is set up", async () => {
    const { docker, starts } = await down();
    rmSync(join(dir, "loge.yaml"));
    await look(docker);
    expect(starts).toEqual([]);
  });
});

it("looks every minute, and says why it cannot only once", async () => {
  yaml();
  vi.useFakeTimers();
  const listContainers = vi.fn(async () => {
    throw new Error("Docker is away");
  });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const docker = { listContainers } as unknown as Docker;
  const stop = keepPortsRetried({ docker, dataDir: dir, engineBusy: () => false });
  await vi.advanceTimersByTimeAsync(3 * 60_000);
  expect(listContainers).toHaveBeenCalledTimes(3);
  expect(error.mock.calls).toEqual([["port retry: Docker is away"]]);
  stop();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listContainers).toHaveBeenCalledTimes(3);
  error.mockRestore();
});
