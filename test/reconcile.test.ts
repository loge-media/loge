import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Service, specHash } from "../src/catalog.ts";
import type { Ctx } from "../src/ctx.ts";
import type { ContainerSummary, Docker } from "../src/docker.ts";
import { StopWaiting, until } from "../src/http.ts";
import { LockLostError } from "../src/lock.ts";
import type { Progress } from "../src/progress.ts";
import { crashLine, planContainer, planOff, reconcile, waitHealthy } from "../src/reconcile.ts";

const svc: Service = { id: "app", plugin: "core", spec: { image: "example/app:1" } };

/** A Docker that only remembers containers in memory and records what was done to them. */
function fakeDocker() {
  const containers: ContainerSummary[] = [];
  const calls: string[] = [];
  let n = 0;
  const docker = {
    ensureNetwork: async () => {},
    hasImage: async () => true,
    listContainers: async () => containers.map((c) => ({ ...c })),
    listVolumes: async () => [],
    create: async (spec: { name: string; labels: Record<string, string> }) => {
      const id = `id${++n}`;
      containers.push({ Id: id, Names: [`/${spec.name}`], Labels: spec.labels, State: "created" } as ContainerSummary);
      calls.push(`create ${id}`);
      return id;
    },
    start: async (id: string) => {
      calls.push(`start ${id}`);
      const c = containers.find((x) => x.Id === id);
      if (c) c.State = "running";
    },
    remove: async (id: string) => {
      calls.push(`remove ${id}`);
      containers.splice(
        containers.findIndex((x) => x.Id === id),
        1,
      );
    },
  };
  return { docker: docker as unknown as Docker, calls, containers };
}

const ctxOf = (docker: Docker, state = new Map<string, unknown>()) =>
  ({
    docker,
    log: () => {},
    store: {
      get: (k: string) => state.get(k),
      set: (k: string, v: unknown) => void (v === undefined ? state.delete(k) : state.set(k, v)),
    },
  }) as unknown as Ctx;

describe("reconcile after a failed preseed", () => {
  it("removes the new container, so the next run creates and preseeds it again", async () => {
    const { docker, calls, containers } = fakeDocker();
    const preseeded: string[] = [];
    const broken = async () => {
      throw new Error("putArchive failed");
    };
    const first = await reconcile(ctxOf(docker), [svc], broken);
    expect(first.results).toEqual([
      { service: "app", step: "container", status: "failed", detail: "putArchive failed" },
    ]);
    expect(calls).toEqual(["create id1", "remove id1"]);
    expect(containers).toEqual([]);

    const second = await reconcile(ctxOf(docker), [svc], async (_s, id) => {
      preseeded.push(id);
    });
    expect(second.results[0]).toMatchObject({ status: "done", detail: "created" });
    expect(preseeded).toEqual(["id2"]);
    expect(calls.slice(2)).toEqual(["create id2", "start id2"]);
  });

  it("retries preseed before starting a container left in created state when cleanup failed", async () => {
    const { docker, calls } = fakeDocker();
    docker.remove = async () => {
      throw new Error("daemon gone");
    };
    await reconcile(ctxOf(docker), [svc], async () => {
      throw new Error("putArchive failed");
    });
    const retry = await reconcile(ctxOf(docker), [svc], async (_, id) => {
      calls.push(`seed ${id}`);
    });
    expect(calls).toEqual(["create id1", "seed id1", "start id1"]);
    expect(retry.results[0]?.status).toBe("done");
  });

  it("leaves an exited container's configuration alone when restarting it", async () => {
    const { docker, containers, calls } = fakeDocker();
    const seed = async () => {
      calls.push("seed");
    };
    await reconcile(ctxOf(docker), [svc], seed);
    const first = containers[0];
    if (!first) throw new Error("missing container");
    first.State = "exited";
    const restart = await reconcile(ctxOf(docker), [svc], seed);
    expect(restart.results[0]).toMatchObject({ status: "ok", detail: "started" });
    expect(calls).toEqual(["create id1", "seed", "start id1", "start id1"]);
  });

  it("still reports the preseed error when removing the container fails too", async () => {
    const { docker } = fakeDocker();
    (docker as unknown as { remove: () => Promise<void> }).remove = () => Promise.reject(new Error("daemon gone"));
    const r = await reconcile(ctxOf(docker), [svc], async () => {
      throw new Error("putArchive failed");
    });
    expect(r.results[0]).toMatchObject({ status: "failed", detail: "putArchive failed" });
  });
});

describe("networks the user connected to a service's container (#116)", () => {
  const next: Service = { ...svc, spec: { image: "example/app:2" } };
  const proxy = { Aliases: ["films", "id1"], IPAMConfig: { IPv4Address: "172.30.1.50" }, IPAddress: "172.30.1.50" };
  const noSeed = async () => {};

  /** fakeDocker() with networks: `gone` ones do not exist any more, `taken` ones refuse the start (a taken address). */
  function world() {
    const f = fakeDocker();
    const on = new Map<string, Record<string, unknown>>();
    const [gone, taken] = [new Set<string>(), new Set<string>()];
    const { create, start, listContainers } = f.docker;
    Object.assign(f.docker, {
      listContainers: async () =>
        (await listContainers()).map((c) => ({ ...c, NetworkSettings: { Networks: on.get(c.Id) } })),
      create: async (spec: Parameters<Docker["create"]>[0]) => {
        const id = await create(spec);
        on.set(id, { loge: { Aliases: ["app"] } });
        return id;
      },
      start: async (id: string) => {
        const bad = Object.keys(on.get(id) ?? {}).find((n) => taken.has(n) || gone.has(n));
        if (bad) {
          f.calls.push(`refuse ${id}`);
          throw new Error(gone.has(bad) ? `network ${bad} not found` : "Address already in use");
        }
        await start(id);
      },
      call: async (method: string, path: string, body?: { Container: string; EndpointConfig: unknown }) => {
        if (path === "/networks/proxy" && method === "GET") {
          f.calls.push("look at proxy");
          if (gone.has("proxy")) throw new Error("network proxy not found");
          return { Containers: taken.has("proxy") ? { other: { IPv4Address: "172.30.1.50/24" } } : {} };
        }
        if (method === "GET") {
          const id = path.split("/")[2] as string;
          f.calls.push(`inspect ${id}`);
          return { Id: id, HostConfig: { NetworkMode: "loge" }, NetworkSettings: { Networks: on.get(id) } };
        }
        const [, , name, what] = path.split("/") as [string, string, string, string];
        const id = body?.Container as string;
        const nets = on.get(id) as Record<string, unknown>;
        f.calls.push(`${what} ${name} ${id}`);
        if (what === "disconnect") delete nets[name];
        else if (gone.has(name)) throw new Error(`network ${name} not found`);
        else if (taken.has(name) && f.containers.find((c) => c.Id === id)?.State === "running") {
          nets[name] = {}; // as Docker 24 leaves it
          throw new Error("Address already in use");
        } else nets[name] = body?.EndpointConfig;
      },
    });
    const state = new Map<string, unknown>();
    const run = async (s: Service, seed: (s: Service, id: string) => Promise<void> = noSeed) => {
      f.calls.length = 0;
      return (await reconcile(ctxOf(f.docker, state), [s], seed)).results[0];
    };
    const nets = (id: string) => on.get(id) as Record<string, unknown>;
    return { ...f, on, gone, taken, state, run, nets };
  }
  /** The first container runs, and the user has connected it to `proxy`. */
  async function connected() {
    const w = world();
    await w.run(svc);
    w.nets("id1").proxy = proxy;
    return w;
  }

  it("are connected with alias and fixed address before the new container starts", async () => {
    const w = await connected();
    expect(await w.run(next)).toMatchObject({ status: "done", detail: "recreated" });
    expect(w.calls).toEqual([
      "inspect id1",
      "remove id1",
      "create id2",
      "look at proxy",
      "connect proxy id2",
      "start id2",
    ]);
    expect(w.nets("id2")).toEqual({
      loge: { Aliases: ["app"] },
      // without the old container's own short id
      proxy: { Aliases: ["films"], IPAMConfig: { IPv4Address: "172.30.1.50" } },
    });
    expect([...w.state.keys()]).toEqual(["image.app"]);
    expect(await w.run(next)).toMatchObject({ status: "ok", detail: "unchanged" });
    expect(w.calls).toEqual([]);
  });

  it("cost no call for a container on Loge's network alone", async () => {
    const w = world();
    await w.run(svc);
    await w.run(next);
    expect(w.calls).toEqual(["remove id1", "create id2", "start id2"]);
  });

  it("that are gone, or whose address is taken, do not keep the service down", async () => {
    const w = await connected();
    w.nets("id1").extra = {};
    w.gone.add("proxy");
    const r = await w.run(next);
    expect(r).toMatchObject({ status: "done" });
    expect(r?.detail).toMatch(/^warning: recreated, but no longer connected to network proxy: .*not found\. Connect/);
    expect(Object.keys(w.nets("id2"))).toEqual(["loge", "extra"]);
    expect(await w.run(next)).toMatchObject({ status: "ok", detail: "unchanged" });

    const t = await connected();
    t.nets("id1").extra = {};
    t.taken.add("proxy");
    const taken = await t.run(next);
    expect(taken?.status).toBe("done");
    expect(taken?.detail).toMatch(/^warning: .*network proxy: another container has the address 172\.30\.1\.50 now/);
    expect(t.containers[0]?.State).toBe("running");
    expect(Object.keys(t.nets("id2"))).toEqual(["loge", "extra"]);
    expect(await t.run(next)).toMatchObject({ status: "ok", detail: "unchanged" });

    // taken after the look, by the time of the start
    const late = await connected();
    const { start } = late.docker;
    late.docker.start = async (id) => {
      late.taken.add("proxy");
      await start(id);
    };
    expect((await late.run(next))?.detail).toMatch(/^warning: .*network proxy: another container has the address/);
    expect(Object.keys(late.nets("id2"))).toEqual(["loge"]);
  });

  it("survive a run that breaks off before the new container runs", async () => {
    const w = await connected();
    // no container at all any more
    const r = await w.run(next, async () => {
      throw new Error("putArchive failed");
    });
    expect(r?.status).toBe("failed");
    expect(w.containers).toEqual([]);
    expect(await w.run(next)).toMatchObject({ status: "done", detail: "created" });
    expect(w.nets("id3").proxy).toMatchObject({ IPAMConfig: { IPv4Address: "172.30.1.50" } });

    // the process ended between create and connect
    const x = await connected();
    const { create } = x.docker;
    x.docker.create = async (spec) => {
      await create(spec);
      throw new Error("killed");
    };
    await x.run(next);
    x.docker.create = create;
    expect(await x.run(next)).toMatchObject({ status: "done", detail: "started" });
    expect(x.calls).toEqual(["look at proxy", "connect proxy id2", "start id2"]);
    expect(await x.run(next)).toMatchObject({ status: "ok", detail: "unchanged" });
  });

  it("stay when the start fails for another reason, also for the next Apply", async () => {
    const w = await connected();
    const { start } = w.docker;
    w.docker.start = async () => {
      throw new Error("Bind for 0.0.0.0:8096 failed: port is already allocated");
    };
    expect(await w.run(next)).toMatchObject({ status: "failed" });
    expect(Object.keys(w.nets("id2"))).toEqual(["loge", "proxy"]);
    w.docker.start = start;
    expect(await w.run(next)).toMatchObject({ status: "done", detail: "started" });
    expect(w.nets("id2").proxy).toMatchObject({ IPAMConfig: { IPv4Address: "172.30.1.50" } });
    expect([...w.state.keys()]).toEqual(["image.app"]);
  });

  it("and Loge's own are there again after a start that Docker refused for a taken port (#199)", async () => {
    const w = await connected();
    const { start } = w.docker;
    w.docker.start = async (id) => {
      w.on.set(id, {}); // as Docker 29 before 29.10 leaves it
      throw new Error("failed to bind host port 0.0.0.0:8096/tcp: address already in use");
    };
    expect(await w.run(next)).toMatchObject({ status: "failed" });
    w.docker.start = start;
    expect(await w.run(next)).toMatchObject({ status: "done", detail: "started" });
    expect(w.nets("id2")).toEqual({
      loge: { Aliases: ["app"] },
      proxy: { Aliases: ["films"], IPAMConfig: { IPv4Address: "172.30.1.50" } },
    });
  });

  it("do not keep a stopped container down either", async () => {
    const w = await connected();
    (w.containers[0] as ContainerSummary).State = "exited";
    w.gone.add("proxy");
    const r = await w.run(svc);
    expect(r?.detail).toMatch(/^warning: started, but no longer connected to network proxy/);
    expect(w.containers[0]?.State).toBe("running");
  });
});

describe("a container whose folder on this host is missing", () => {
  it("fails with what is missing instead of Docker's start error", async () => {
    const { docker } = fakeDocker();
    Object.assign(docker, {
      start: async (id: string) => {
        throw new Error(`POST /containers/${id}/start: 500 Bind mount failed: '/srv/media' does not exist`);
      },
    });
    const r = await reconcile(ctxOf(docker), [svc], async () => {});
    expect(r.results[0]).toMatchObject({ status: "failed" });
    expect(r.results[0]?.detail).toMatch(/^The folder \/srv\/media does not exist on this host/);
  });
});

describe("a plugin that was switched off", () => {
  it("stops its container also while it is crashing and restarting, and leaves a stopped one alone", async () => {
    const { docker, containers, calls } = fakeDocker();
    const stopped: string[] = [];
    Object.assign(docker, { stop: async (id: string) => void stopped.push(id) });
    const off = (Id: string, State: string) =>
      ({ Id, Names: [`/loge-${Id}`], Labels: { "loge.service": Id }, State }) as unknown as ContainerSummary;
    containers.push(off("books", "restarting"), off("subs", "running"), off("old", "exited"));
    const r = await reconcile(ctxOf(docker), [], async () => {});
    expect(stopped).toEqual(["books", "subs"]);
    expect(r.results).toEqual([
      { service: "books", step: "container", status: "done", detail: "stopped (plugin off)" },
      { service: "subs", step: "container", status: "done", detail: "stopped (plugin off)" },
    ]);
    expect(calls).toEqual([]); // nothing removed
  });
});

describe("the decision that Apply and its preview share (#6)", () => {
  const box = (over: Partial<ContainerSummary> = {}) =>
    ({
      Id: "old",
      Names: ["/loge-app"],
      Image: "example/app:1",
      Labels: { "loge.service": "app", "loge.spec-hash": specHash(svc) },
      State: "running",
      ...over,
    }) as ContainerSummary;
  const image: Service = { ...svc, spec: { image: "example/app:2" } };
  const settings: Service = { ...svc, spec: { ...svc.spec, env: { A: "1" } } };
  const endpoint = [{ network: "proxy", config: {} }];

  // what is planned, and what Apply then does with the same containers
  it.each([
    ["no container", svc, [], undefined, "create", "created", ["create id1", "start id1"]],
    ["another image", image, [box()], undefined, "recreate", "recreated", ["remove old", "create id1", "start id1"]],
    [
      "other settings",
      settings,
      [box()],
      undefined,
      "recreate",
      "recreated",
      ["remove old", "create id1", "start id1"],
    ],
    ["stopped", svc, [box({ State: "exited" })], undefined, "start", "started", ["start old"]],
    ["never started", svc, [box({ State: "created" })], undefined, "start", "started", ["start old"]],
    ["stopped, old settings", settings, [box({ State: "exited" })], undefined, "recreate", "recreated", undefined],
    ["a network missing", svc, [box()], endpoint, "connect", "networks connected", ["connect", "start old"]],
    // what a refused start left behind (#199): it runs, but nobody reaches it
    [
      "not on Loge's network",
      svc,
      [box({ NetworkSettings: { Networks: {} } })],
      undefined,
      "recreate",
      "recreated",
      ["remove old", "create id1", "start id1"],
    ],
    [
      "on Loge's network",
      svc,
      [box({ NetworkSettings: { Networks: { loge: {} } } })],
      undefined,
      "unchanged",
      "unchanged",
      [],
    ],
    ["as it should be", svc, [box()], undefined, "unchanged", "unchanged", []],
  ] as const)("%s", async (_what, want, there, networks, change, detail, does) => {
    const { docker, calls, containers } = fakeDocker();
    Object.assign(docker, { call: async () => void calls.push("connect") });
    containers.push(...there);
    const state = new Map<string, unknown>(networks ? [["networks.app", networks]] : []);
    expect(
      planContainer(want, there as unknown as ContainerSummary[], (id) => state.has(`networks.${id}`)).change,
    ).toBe(change);
    const r = await reconcile(ctxOf(docker, state), [want], async () => {});
    expect(r.results.map((x) => x.detail)).toEqual([detail]);
    if (does) expect(calls).toEqual(does);
  });

  it("stops what is switched off, and removes only the search at home", async () => {
    const { docker, calls, containers } = fakeDocker();
    Object.assign(docker, { stop: async (id: string) => void calls.push(`stop ${id}`) });
    const off = (Id: string, State: string) =>
      box({ Id, Names: [`/loge-${Id}`], Labels: { "loge.service": Id }, State });
    containers.push(box(), off("books", "running"), off("old", "exited"), off("discovery", "exited"));
    containers.push(box({ Id: "helper", Names: ["/loge-helper-1"], Labels: {} }));
    const plan = planOff([svc], [...containers]);
    expect(plan.map((p) => [p.service, p.stop, p.remove])).toEqual([
      ["books", true, false],
      ["discovery", false, true],
    ]);
    await reconcile(ctxOf(docker), [svc], async () => {});
    expect(calls).toEqual(["stop books", "remove discovery"]);
  });
});

it("says that images load and containers start; a second run without changes loads and changes nothing", async () => {
  const { docker } = fakeDocker();
  let here = false;
  const dir = mkdtempSync(join(tmpdir(), "loge-progress-"));
  Object.assign(docker, {
    hasImage: async () => here,
    pull: async (_ref: string, onLayer?: (id: string, bytes: number) => void) => {
      onLayer?.("layer", 9);
      here = true;
    },
    call: async () => ({ Id: "sha256:1" }),
  });
  const ctx = ctxOf(docker);
  Object.assign(ctx.store, { dataDir: dir });
  const told: Progress[] = [];
  const run = () => reconcile({ ...ctx, progress: (p) => told.push(p) }, [svc], async () => {});
  expect((await run()).results).toMatchObject([{ status: "done", detail: "created" }]);
  expect(told).toEqual([
    { stage: "images", ready: 0, total: 1, bytes: 0, loading: false },
    { stage: "images", ready: 0, total: 1, bytes: 9, loading: true },
    { stage: "images", ready: 1, total: 1, bytes: 9, loading: true },
    { stage: "containers" },
  ]);
  told.length = 0;
  expect((await run()).results).toMatchObject([{ status: "ok", detail: "unchanged" }]);
  expect(told).toEqual([{ stage: "containers" }]);
  rmSync(dir, { recursive: true, force: true });
});

describe("an update whose image could not be pulled (#39)", () => {
  it("copies the volumes on the later Apply, before the old container goes", async () => {
    const { docker, calls } = fakeDocker();
    await reconcile(ctxOf(docker), [svc], async () => {});
    calls.length = 0;
    const next: Service = { ...svc, spec: { image: "example/app:2" } };
    const copy = async (_s: Service, id?: string) => void calls.push(`copy ${id}`);
    Object.assign(docker, {
      hasImage: async () => false,
      pull: async () => {
        throw new Error("registry down");
      },
    });
    const first = await reconcile(ctxOf(docker), [next], async () => {}, copy);
    expect(first.results[0]?.status).toBe("failed");
    expect(calls).toEqual([]);
    Object.assign(docker, { hasImage: async () => true });
    await reconcile(ctxOf(docker), [next], async () => {}, copy);
    expect(calls.slice(0, 2)).toEqual(["copy id1", "remove id1"]);
  });
});

describe("an update of a service whose container is missing (#39)", () => {
  const state = new Map<string, unknown>();
  const vol = { ...svc, ownVolumes: "1:1", spec: { ...svc.spec, mounts: ["loge-app-config:/config"] } };
  const next: Service = { ...vol, spec: { ...vol.spec, image: "example/app:2" } };
  const setup = async () => {
    state.clear();
    const f = fakeDocker();
    Object.assign(f.docker, {
      ensureVolume: async (v: string) => void f.calls.push(`volume ${v}`),
      runOnce: async () => {
        f.calls.push("chown");
        return { code: 0, output: "" };
      },
    });
    await reconcile(ctxOf(f.docker, state), [vol], async () => {});
    // a changed setting: the old container goes, the new one cannot be prepared
    const changed = { ...vol, spec: { ...vol.spec, env: { A: "1" } } } as Service;
    const r = await reconcile(ctxOf(f.docker, state), [changed], async () => {
      throw new Error("putArchive failed");
    });
    expect(r.results[0]?.status).toBe("failed");
    expect(f.containers).toEqual([]);
    f.calls.length = 0;
    const hook = async (_s: Service, id?: string) => void f.calls.push(`copy ${id}`);
    return { ...f, hook };
  };

  it("copies its volumes before anything touches them", async () => {
    const { docker, calls, hook } = await setup();
    const seed = async () => void calls.push("seed");
    await reconcile(ctxOf(docker, state), [next], seed, hook);
    expect(calls).toEqual(["copy undefined", "volume loge-app-config", "chown", "create id3", "seed", "start id3"]);
  });

  it("changes nothing when the copy fails, and copies on the next Apply", async () => {
    const { docker, calls, hook } = await setup();
    const r = await reconcile(
      ctxOf(docker, state),
      [next],
      async () => {},
      async () => {
        throw new Error("no space left");
      },
    );
    expect(r.results[0]).toMatchObject({ status: "failed", detail: "no space left" });
    expect(calls).toEqual([]);
    await reconcile(ctxOf(docker, state), [next], async () => {}, hook);
    expect(calls[0]).toBe("copy undefined");
  });

  it("does not copy when the image is the one it last ran on; does when that is not known", async () => {
    const same = await setup();
    await reconcile(ctxOf(same.docker, state), [vol], async () => {}, same.hook);
    expect(same.calls).not.toContain("copy undefined");
    const unknown = await setup();
    await reconcile(ctxOf(unknown.docker), [vol], async () => {}, unknown.hook);
    expect(unknown.calls[0]).toBe("copy undefined");
  });
});

describe("the owner of a service's volumes (#108)", () => {
  const helperDocker = (code = 0) => {
    const f = fakeDocker();
    const runs: { cmd: string[]; mounts: string[] }[] = [];
    Object.assign(f.docker, {
      ensureVolume: async () => {},
      runOnce: async (_image: string, cmd: string[], mounts: string[]) => {
        f.calls.push("chown");
        runs.push({ cmd, mounts });
        return { code, output: "refused" };
      },
    });
    return { ...f, runs };
  };
  const own = (uid: string, mounts: string[]): Service => ({
    ...svc,
    ownVolumes: uid,
    spec: { ...svc.spec, user: uid, mounts },
  });

  it("hands over the whole volume, never the NAS share, before the container is made again", async () => {
    const { docker, runs, calls } = helperDocker();
    const mounts = ["loge-nas-media-0a1b2c3d:/media", "loge-app-config:/config", "loge-app-meta:/metadata"];
    await reconcile(ctxOf(docker), [own("1000:1000", mounts)], async () => {});
    await reconcile(ctxOf(docker), [own("1001:1001", mounts)], async () => {});
    expect(calls).toEqual(["chown", "create id1", "start id1", "remove id1", "chown", "create id2", "start id2"]);
    expect(runs[1]).toEqual({
      cmd: ["chown", "-Rh", "1001:1001", "/v0", "/v1"],
      mounts: ["loge-app-config:/v0", "loge-app-meta:/v1"],
    });
  });

  it("starts no helper for a NAS share alone, and makes no container when the helper fails", async () => {
    const nas = helperDocker();
    await reconcile(ctxOf(nas.docker), [own("1000:1000", ["loge-nas-media-0a1b2c3d:/media"])], async () => {});
    expect(nas.runs).toEqual([]);
    const bad = helperDocker(1);
    const r = await reconcile(ctxOf(bad.docker), [own("1000:1000", ["loge-app-config:/config"])], async () => {});
    expect(r.results[0]).toMatchObject({ status: "failed", detail: "chown volumes: refused" });
    expect(bad.containers).toEqual([]);
  });
});

describe("until()", () => {
  it("ends the wait at once on StopWaiting and still retries other errors", async () => {
    let calls = 0;
    const t0 = Date.now();
    await expect(
      until(
        "x",
        async () => {
          calls++;
          throw new StopWaiting("x exited with code 1");
        },
        5000,
        10,
      ),
    ).rejects.toThrow("x exited with code 1");
    expect(calls).toBe(1);
    expect(Date.now() - t0).toBeLessThan(1000);

    let tries = 0;
    const v = await until(
      "y",
      async () => {
        if (++tries < 3) throw new Error("not yet");
        return "up";
      },
      5000,
      10,
    );
    expect(v).toBe("up");
    expect(tries).toBe(3);
  });
});

describe("waitHealthy with a broken container", () => {
  type State = { Running: boolean; Status: string; ExitCode?: number; OOMKilled?: boolean };
  let server: Server | undefined;
  afterEach(() => server?.close());

  /** A health URL that answers 200 once `up()` returns true, 503 before. */
  async function healthUrl(up: () => boolean): Promise<string> {
    server = createServer((_req, res) => {
      res.statusCode = up() ? 200 : 503;
      res.end();
    });
    await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  /** Each inspect returns the next state of `seq` (the last one repeats). */
  function run(seq: { State: State; RestartCount?: number }[], base: string, health: string | undefined = "/ping") {
    let i = 0;
    const docker = {
      inspect: async () => ({ Id: "id1", ...seq[Math.min(i++, seq.length - 1)] }),
      logs: async () => "starting\nError: cannot open /config/config.xml?apikey=abc123\n",
    } as unknown as Docker;
    const store = { dataDir: "/nonexistent" };
    const ctx = { docker, store, log: () => {}, url: () => base } as unknown as Ctx;
    const app: Service = { ...svc, health };
    return waitHealthy(ctx, [app], new Map([["app", "id1"]]), 3000, 10, 30);
  }

  const running: State = { Running: true, Status: "running", ExitCode: 0 };

  it("fails at the first poll when the container has exited", async () => {
    const base = await healthUrl(() => false);
    const t0 = Date.now();
    const [r] = await run([{ State: running }, { State: { Running: false, Status: "exited", ExitCode: 1 } }], base);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.detail).toBe("app exited with code 1 | log: Error: cannot open /config/config.xml?apikey=***");
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("says out of memory when the kernel killed it", async () => {
    const base = await healthUrl(() => false);
    const [r] = await run(
      [{ State: running }, { State: { Running: false, Status: "exited", ExitCode: 137, OOMKilled: true } }],
      base,
    );
    expect(r?.detail).toMatch(/^app was killed: out of memory/);
  });

  it("fails when the restart count climbs by 3", async () => {
    const base = await healthUrl(() => false);
    const restarting: State = { Running: true, Status: "restarting", ExitCode: 2 };
    const [r] = await run(
      [0, 0, 1, 2, 3].map((n) => ({ State: n ? restarting : running, RestartCount: n })),
      base,
    );
    expect(r?.detail).toMatch(/^app keeps restarting \(3 restarts, last exit code 2\)/);
  });

  it("still passes a container that restarts once and then answers", async () => {
    let polls = 0;
    const base = await healthUrl(() => ++polls > 3);
    const [r] = await run(
      [
        { State: running, RestartCount: 0 },
        { State: { Running: true, Status: "restarting", ExitCode: 1 }, RestartCount: 1 },
        { State: running, RestartCount: 1 },
      ],
      base,
    );
    expect(r).toMatchObject({ status: "ok" });
  });

  it("passes a healthy container as before, and waits out a restarting one without a health path", async () => {
    const base = await healthUrl(() => true);
    expect((await run([{ State: running }], base))[0]).toMatchObject({ status: "ok" });
    const [r] = await run(
      [
        { State: running, RestartCount: 0 },
        { State: { Running: true, Status: "restarting" }, RestartCount: 1 },
        { State: running, RestartCount: 1 },
      ],
      base,
      undefined,
    );
    expect(r).toMatchObject({ status: "ok" });
  });
});

describe("the log line shown for a container that does not come up", () => {
  // the end of what Audiobookshelf 2.37 prints when it may not bind port 80 (a kernel older than 4.11)
  const node = `node:events:505
    throw er; // Unhandled 'error' event
    ^

Error: listen EACCES: permission denied 0.0.0.0:80
    at Server.setupListenHandle [as _listen2] (node:net:2368:21)
    at Server.start (/app/dist-server/server/Server.js:421:25)
Emitted 'error' event on Server instance at:
    at emitErrorNT (node:net:2478:8) {
  code: 'EACCES',
  errno: -13,
  syscall: 'listen',
  address: '0.0.0.0',
  port: 80
}

Node.js v24.22.1
`;

  it("is the thrown error, not Node's version banner", () => {
    expect(crashLine(node)).toBe("Error: listen EACCES: permission denied 0.0.0.0:80");
  });

  it("is a line with an error word, else the last line", () => {
    expect(crashLine("[info] starting\n[error] database is locked\n[info] exiting")).toBe("[error] database is locked");
    expect(crashLine("fatal: cannot open /config/app.db")).toBe("fatal: cannot open /config/app.db");
    expect(
      crashLine('Traceback (most recent call last):\n  File "/app/x.py", line 1\nPermissionError: [Errno 13] /config'),
    ).toBe("PermissionError: [Errno 13] /config");
    expect(crashLine("one\ntwo\n")).toBe("two");
    expect(crashLine("Node.js v24.22.1")).toBe("Node.js v24.22.1");
    expect(crashLine("")).toBe("");
  });
});

describe("reconcile when the run lock is taken over", () => {
  const two: Service[] = [svc, { id: "other", plugin: "core", spec: { image: "example/other:1" } }];
  /** A lockCheck that fails from its n-th call on, as LockLostError does once another run took the lock. */
  const lostAt = (n: number) => {
    let calls = 0;
    return () => {
      if (++calls >= n) throw new LockLostError(undefined);
    };
  };

  it("stops before the next service and hands on what it did", async () => {
    const { docker, calls } = fakeDocker();
    const ctx = { ...ctxOf(docker), lockCheck: lostAt(2) } as Ctx;
    const err = await reconcile(ctx, two, async () => {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LockLostError);
    expect((err as LockLostError).done).toEqual([
      { service: "app", step: "container", status: "done", detail: "created" },
    ]);
    expect(calls).toEqual(["create id1", "start id1"]); // nothing for "other"
  });

  it("does not recreate a container after the copy of its volumes, when the lock went meanwhile", async () => {
    const { docker, calls, containers } = fakeDocker();
    containers.push({
      Id: "old",
      Names: ["/loge-app"],
      Image: "example/app:0",
      Labels: { "loge.managed": "true", "loge.service": "app" },
      State: "running",
    } as ContainerSummary);
    const copied: string[] = [];
    const ctx = { ...ctxOf(docker), lockCheck: lostAt(2) } as Ctx;
    const err = await reconcile(
      ctx,
      [svc],
      async () => {},
      async (s) => {
        copied.push(s.id);
      },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LockLostError);
    expect(copied).toEqual(["app"]);
    expect(calls).toEqual([]); // the old container stays, no new one, and nothing starts it
    expect((err as LockLostError).done).toEqual([
      {
        service: "app",
        step: "container",
        status: "failed",
        detail: expect.stringMatching(/stays stopped until you run Apply again$/),
      },
    ]);
  });

  it("stops no container of a plugin that was turned off once the lock went", async () => {
    const { docker, containers } = fakeDocker();
    const stopped: string[] = [];
    (docker as unknown as { stop: (id: string) => Promise<void> }).stop = async (id) => {
      stopped.push(id);
    };
    containers.push({
      Id: "gone",
      Names: ["/loge-gone"],
      Image: "example/gone:1",
      Labels: { "loge.managed": "true", "loge.service": "gone" },
      State: "running",
    } as ContainerSummary);
    const ctx = { ...ctxOf(docker), lockCheck: lostAt(2) } as Ctx; // 1: before "app", 2: after the loop
    const err = await reconcile(ctx, [svc], async () => {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LockLostError);
    expect((err as LockLostError).done).toEqual([
      { service: "app", step: "container", status: "done", detail: "created" },
    ]);
    expect(stopped).toEqual([]);
  });
});
