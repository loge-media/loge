// The front door (Caddy) holds the ports of all services. A port that something else on the host has must cost only the
// service it is for, and a new Caddy that does not start must not cost the one that ran.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { type Service, specHash } from "../src/catalog.ts";
import { loadConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import type { ContainerSpec, ContainerSummary, Docker } from "../src/docker.ts";
import { asMade, leftOut } from "../src/front-door.ts";
import { LockLostError } from "../src/lock.ts";
import { services } from "../src/plugins/index.ts";
import { retryPorts } from "../src/port-retry.ts";
import { reconcile } from "../src/reconcile.ts";
import { Store } from "../src/secrets.ts";

const AUDIOBOOKS = 13378;

let dir: string;
let log: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loge-front-"));
  log = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface Box {
  id: string;
  name: string;
  labels: Record<string, string>;
  image: string;
  /** "address:port" or "port" → the container's port */
  ports: Record<string, string>;
  state: string;
  restarts: number;
  file: string;
}

const portOf = (at: string) => Number(at.slice(at.lastIndexOf(":") + 1));

/** A host with Docker: a port has one holder at a time, and a start that needs a taken one is refused in Docker's words. */
class Host {
  boxes: Box[] = [];
  /** ports of programs that Docker knows nothing about */
  programs = new Set<number>();
  /** every change, for "nothing was touched" */
  did: string[] = [];
  /** whether Caddy takes this Caddyfile */
  accepts = (_file: string) => true;
  /** the front door was closed while this was asked */
  askedWhileClosed: string[] = [];
  private n = 0;

  at = (id: string) => this.boxes.find((b) => b.id === id || b.name === id);
  named = (name: string) => this.boxes.find((b) => b.name === name);
  foreign(name: string, port: number) {
    this.boxes.push({
      id: name,
      name,
      labels: {},
      image: "example/other",
      ports: { [port]: "80/tcp" },
      state: "running",
      restarts: 0,
      file: "",
    });
  }
  /** what somebody in the home network finds behind this port */
  opens = (port: number) =>
    this.boxes.find((b) => b.state === "running" && Object.keys(b.ports).some((p) => portOf(p) === port))?.name;

  readonly docker = {
    ensureNetwork: async () => {},
    ensureVolume: async () => {},
    hasImage: async () => true,
    listVolumes: async () => [],
    runOnce: async () => ({ code: 0, output: "" }),
    logs: async () => "Error: adapting config using caddyfile: unrecognized directive",
    listContainers: async (label?: string) =>
      this.boxes
        .filter((b) => !label || b.labels["loge.managed"])
        .map(
          (b) =>
            ({
              Id: b.id,
              Names: [`/${b.name}`],
              Image: b.image,
              Labels: b.labels,
              State: b.state,
              Ports:
                b.state === "running"
                  ? Object.keys(b.ports).map((p) => ({ PrivatePort: 80, PublicPort: portOf(p), Type: "tcp" }))
                  : [],
              NetworkSettings: { Networks: { loge: {} } },
            }) as unknown as ContainerSummary,
        ),
    inspect: async (id: string) => {
      const b = this.at(id);
      return (
        b && {
          Id: b.id,
          RestartCount: b.restarts,
          State: { Running: b.state === "running", Status: b.state, ExitCode: 1, Error: "" },
        }
      );
    },
    call: async () => ({ NetworkSettings: { Networks: { loge: {} } } }),
    exec: async (id: string) => ({ code: this.at(id)?.state === "running" ? 0 : 1, output: "" }),
    create: async (spec: ContainerSpec) => {
      if (this.named(spec.name)) throw new Error(`the name ${spec.name} is in use`);
      const id = `${spec.name}#${++this.n}`;
      this.boxes.push({
        id,
        name: spec.name,
        labels: spec.labels,
        image: spec.image,
        ports: spec.ports ?? {},
        state: "created",
        restarts: 0,
        file: spec.env?.CADDYFILE ?? "",
      });
      if (!spec.labels["loge.helper"]) this.did.push(`create ${spec.name}`);
      return id;
    },
    start: async (id: string) => {
      const b = this.at(id) as Box;
      if (b.labels["loge.helper"] && this.named("loge-caddy") && this.named("loge-caddy")?.state !== "running")
        this.askedWhileClosed.push(b.name);
      for (const at of Object.keys(b.ports)) {
        const port = portOf(at);
        if (this.opens(port) && this.opens(port) !== b.name)
          throw new Error(
            `POST /containers/${id}/start: 500 failed to set up container networking: driver failed programming external connectivity on endpoint ${b.name} (f00): Bind for 0.0.0.0:${port} failed: port is already allocated`,
          );
        if (this.programs.has(port))
          throw new Error(
            `POST /containers/${id}/start: 500 failed to set up container networking: driver failed programming external connectivity on endpoint ${b.name} (f00): failed to bind host port 0.0.0.0:${port}/tcp: address already in use`,
          );
      }
      b.state = b.labels["loge.helper"] || !this.accepts(b.file) ? "exited" : "running";
      if (!b.labels["loge.helper"]) this.did.push(`start ${b.name}`);
    },
    stop: async (id: string) => {
      const b = this.at(id);
      if (b?.state === "running") this.did.push(`stop ${b.name}`);
      if (b) b.state = "exited";
    },
    remove: async (id: string) => {
      const b = this.at(id);
      if (b && !b.labels["loge.helper"]) this.did.push(`remove ${b.name}`);
      this.boxes = this.boxes.filter((x) => x !== b);
    },
    rename: async (id: string, name: string) => {
      if (this.named(name)) throw new Error(`the name ${name} is in use`);
      (this.at(id) as Box).name = name;
    },
  };
}

function yaml(plugins: string[], extra: Record<string, unknown> = {}) {
  writeFileSync(
    join(dir, "loge.yaml"),
    stringify({
      version: 1,
      mode: "download",
      storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
      admin: { passwordFile: join(dir, "password") },
      plugins,
      ...extra,
    }),
  );
}
const PLAIN = ["core", "downloads"];
const MORE = [...PLAIN, "audiobooks"];

const planned = () => {
  const config = loadConfig(join(dir, "loge.yaml"));
  const store = new Store(dir);
  return { config, store, secrets: new Secrets(store, config) };
};
async function apply(host: Host, lockCheck?: () => void) {
  host.did = [];
  const { config, store, secrets } = planned();
  const ctx = {
    lockCheck,
    config,
    store,
    secrets,
    docker: host.docker as unknown as Docker,
    log: (m: string) => log.push(m),
  };
  const { results, ids } = await reconcile(ctx as unknown as Ctx, services(config, secrets), async () => {});
  return { results, ids, failed: results.filter((r) => r.status === "failed") };
}
/** Containers of Loge's own, without helpers: nothing of a run may be left over. */
const own = (host: Host) => host.boxes.filter((b) => b.name.startsWith("loge-")).map((b) => b.name);

describe("a new service whose port something else has", () => {
  it.each([
    ["another container", (h: Host) => h.foreign("wiki", AUDIOBOOKS), 'container "wiki"'],
    ["a program on the host", (h: Host) => h.programs.add(AUDIOBOOKS), "a program on the host"],
  ])("fails alone, and everything that ran stays open: %s", async (_what, take, who) => {
    const host = new Host();
    yaml(PLAIN);
    expect((await apply(host)).failed).toEqual([]);
    expect(host.opens(8096)).toBe("loge-caddy");
    take(host);

    yaml(MORE);
    const run = await apply(host);
    expect(run.failed.map((r) => r.service)).toEqual(["audiobookshelf"]);
    const why = run.failed[0]?.detail ?? "";
    expect(why).toContain(`Port ${AUDIOBOOKS} on this host is already in use by ${who}`);
    expect(why).toContain('switch "Audiobooks and podcasts" off again');
    expect(why).not.toMatch(/POST|endpoint|driver/);
    for (const port of [8096, 7878, 8989]) expect(host.opens(port)).toBe("loge-caddy");
    // the running front door was not even touched: without that port it is what it was
    expect(host.did.filter((d) => d.includes("caddy"))).toEqual([]);
    expect(host.askedWhileClosed).toEqual([]);
    expect(host.named("loge-audiobookshelf")?.state).toBe("running");
    // what Doctor, Services and the start after a reboot go by, also for a container that is older than this Apply
    const { config, store, secrets } = planned();
    const caddy = services(config, secrets).find((s) => s.id === "caddy") as Service;
    expect(leftOut(store)).toEqual([AUDIOBOOKS]);
    expect(host.named("loge-caddy")?.labels["loge.spec-hash"]).toBe(specHash(asMade(caddy, leftOut(store))));
  });

  it("opens with the first Apply after the port is free, and the one after that changes nothing", async () => {
    const host = new Host();
    yaml(PLAIN);
    await apply(host);
    host.programs.add(AUDIOBOOKS);
    yaml(MORE);
    await apply(host);
    expect((await apply(host)).failed).toHaveLength(1); // still taken: said again, nothing made anew
    expect(host.did).toEqual([]);

    host.programs.clear();
    expect((await apply(host)).failed).toEqual([]);
    expect(host.opens(AUDIOBOOKS)).toBe("loge-caddy");
    expect(leftOut(planned().store)).toEqual([]);
    expect((await apply(host)).results.every((r) => r.status === "ok")).toBe(true);
    expect(host.did).toEqual([]);
    expect(own(host).filter((n) => n.includes("caddy"))).toEqual(["loge-caddy"]);
  });

  it("lets the rest of the same Apply through", async () => {
    const host = new Host();
    yaml(PLAIN);
    await apply(host);
    host.foreign("wiki", AUDIOBOOKS);
    yaml([...MORE, "requests"]);
    expect((await apply(host)).failed.map((r) => r.service)).toEqual(["audiobookshelf"]);
    expect(host.opens(5055)).toBe("loge-caddy");
    expect(host.opens(8096)).toBe("loge-caddy");
    expect(host.named("loge-caddy")?.file).not.toContain(`:${AUDIOBOOKS}`);
  });

  it("does not keep a first install closed either", async () => {
    const host = new Host();
    host.foreign("their-radarr", 7878);
    host.programs.add(8989);
    yaml(PLAIN);
    const run = await apply(host);
    expect(run.failed.map((r) => r.service).sort()).toEqual(["radarr", "sonarr"]);
    expect(run.failed.map((r) => r.detail).join()).not.toContain("switch");
    expect(host.opens(8096)).toBe("loge-caddy");
  });

  it("is started again as it was made after a restart of the host", async () => {
    const host = new Host();
    host.foreign("wiki", AUDIOBOOKS);
    yaml(MORE);
    await apply(host);
    const caddy = host.named("loge-caddy") as Box;
    caddy.state = "exited";
    const { inspect } = host.docker;
    host.docker.inspect = async (id) => {
      const c = await inspect(id);
      if (c && id === caddy.id && caddy.state === "exited")
        c.State.Error = "failed to bind host port 0.0.0.0:8096/tcp: address already in use";
      return c;
    };
    await retryPorts(
      {
        docker: host.docker as unknown as Docker,
        dataDir: dir,
        engineBusy: () => false,
        log: (m) => log.push(m),
        ctxOf: async () => planned(),
      },
      new Map(),
    );
    expect(caddy.state).toBe("running");
  });
});

describe("ports 80 and 443, which no single service can do without", () => {
  it("leave the running front door as it is when something else has them", async () => {
    const host = new Host();
    yaml(PLAIN);
    await apply(host);
    host.programs.add(443);
    yaml(PLAIN, { access: { mode: "domain", domain: "example.org", email: "admin@example.org" } });
    const run = await apply(host);
    expect(run.failed.map((r) => r.service)).toEqual(["caddy"]);
    expect(run.failed[0]?.detail).toContain("Port 443 on this host is already in use");
    expect(run.failed[0]?.detail).toContain("stays as it was");
    expect(run.ids.get("caddy")).toBe(host.named("loge-caddy")?.id);
    expect(host.did.filter((d) => d.includes("caddy"))).toEqual([]);
    expect(host.opens(8096)).toBe("loge-caddy");
  });
});

describe("a new front door that does not start", () => {
  /** Runs without audiobooks; the next Apply makes Caddy anew. */
  async function running(): Promise<{ host: Host; before: string }> {
    const host = new Host();
    yaml(PLAIN);
    await apply(host);
    yaml(MORE);
    return { host, before: host.named("loge-caddy")?.id as string };
  }
  const sameAsBefore = (host: Host, before: string) => {
    expect(host.named("loge-caddy")?.id).toBe(before);
    expect(host.opens(8096)).toBe("loge-caddy");
    expect(own(host).filter((n) => n.includes("caddy") || n.includes("helper"))).toEqual(["loge-caddy"]);
  };

  it("gives way to the one before: it ends right after its start", async () => {
    const { host, before } = await running();
    host.accepts = (file) => !file.includes(`:${AUDIOBOOKS}`);
    const run = await apply(host);
    expect(run.failed.map((r) => r.service)).toEqual(["caddy"]);
    expect(run.failed[0]?.detail).toMatch(/stays as it was.*unrecognized directive/);
    expect(run.ids.get("caddy")).toBe(before);
    sameAsBefore(host, before);
    // and once the reason is gone, the next Apply gets through
    host.accepts = () => true;
    expect((await apply(host)).failed).toEqual([]);
    expect(host.opens(AUDIOBOOKS)).toBe("loge-caddy");
  });

  it.each(["create", "start"] as const)("gives way to the one before: Docker refuses its %s", async (step) => {
    const { host, before } = await running();
    const real = host.docker[step] as (x: never) => Promise<unknown>;
    Object.assign(host.docker, {
      [step]: async (x: never) => {
        const name = step === "create" ? (x as ContainerSpec).name : host.at(x)?.name;
        const old = step === "start" && x === (before as never);
        if (name === "loge-caddy" && !old) throw new Error("no space left on device");
        return real(x);
      },
    });
    const run = await apply(host);
    expect(run.failed[0]?.detail).toContain("no space left on device");
    sameAsBefore(host, before);
  });

  it("leaves a stranger's container alone that has the name by then, and stays open under the other name", async () => {
    const { host, before } = await running();
    const { create } = host.docker;
    host.docker.create = async (spec) => {
      if (spec.name === "loge-caddy" && !host.named("loge-caddy")) host.foreign("loge-caddy", 9999);
      return create(spec);
    };
    const run = await apply(host);
    expect(run.failed.map((r) => r.service)).toEqual(["caddy"]);
    expect(host.named("loge-caddy")?.image).toBe("example/other");
    expect(host.named("loge-caddy-before")?.id).toBe(before);
    expect(host.opens(8096)).toBe("loge-caddy-before");
    // the next one cannot put it right either, and still closes nothing
    host.docker.create = create;
    expect((await apply(host)).failed.map((r) => r.service)).toEqual(["caddy"]);
    expect(host.named("loge-caddy")?.image).toBe("example/other");
    expect(host.opens(8096)).toBe("loge-caddy-before");
    // once the name is free again, everything is as it should be
    await host.docker.remove("loge-caddy");
    expect((await apply(host)).failed).toEqual([]);
    expect(host.opens(AUDIOBOOKS)).toBe("loge-caddy");
    expect(own(host).filter((n) => n.includes("caddy"))).toEqual(["loge-caddy"]);
  });

  it("still knows which port the one before was made without", async () => {
    const host = new Host();
    yaml(MORE);
    host.programs.add(AUDIOBOOKS);
    await apply(host);
    host.programs.clear();
    host.accepts = (file) => !file.includes(`:${AUDIOBOOKS}`);
    expect((await apply(host)).failed.map((r) => r.service)).toEqual(["caddy"]);
    expect(leftOut(planned().store)).toEqual([AUDIOBOOKS]);
  });

  it("leaves out a port that turns out to be taken only when the new one starts", async () => {
    const { host } = await running();
    const { start } = host.docker;
    host.docker.start = async (id) => {
      if (host.at(id)?.name === "loge-caddy") host.programs.add(AUDIOBOOKS); // right after the check
      return start(id);
    };
    expect((await apply(host)).failed.map((r) => r.service)).toEqual(["audiobookshelf"]);
    expect(host.opens(8096)).toBe("loge-caddy");
    expect(own(host).filter((n) => n.includes("caddy"))).toEqual(["loge-caddy"]);
  });

  it("is the front door also when the old one cannot be removed, and the next Apply does that", async () => {
    const { host, before } = await running();
    const { remove } = host.docker;
    host.docker.remove = async (id) => {
      if (id === before) throw new Error("driver failed to remove root filesystem");
      return remove(id);
    };
    const run = await apply(host);
    expect(run.failed).toEqual([]);
    expect(run.ids.get("caddy")).toBe(host.named("loge-caddy")?.id);
    expect(run.ids.get("caddy")).not.toBe(before);
    expect(host.opens(AUDIOBOOKS)).toBe("loge-caddy");
    expect(log.join("\n")).toContain("driver failed to remove root filesystem");
    host.docker.remove = remove;
    expect((await apply(host)).failed).toEqual([]);
    expect(own(host).filter((n) => n.includes("caddy"))).toEqual(["loge-caddy"]);
    await apply(host);
    expect(host.did).toEqual([]);
  });

  it("says that the way in is closed when the one before does not start again either", async () => {
    const { host } = await running();
    const real = host.docker.start;
    host.docker.start = async (id) => {
      if (host.at(id)?.name === "loge-caddy") throw new Error("Docker is out of order");
      return real(id);
    };
    expect((await apply(host)).failed[0]?.detail).toMatch(/^The front door is closed/);
  });
});

describe("a front door that is down because something has one of its ports for good", () => {
  it("opens without that port, also when it is one for Tailscale", async () => {
    const host = new Host();
    yaml(PLAIN, { access: { mode: "tailscale", tailscale: {} } });
    await apply(host);
    (host.named("loge-caddy") as Box).state = "exited"; // a reboot, and another container was faster
    host.foreign("wiki", 48096);
    const run = await apply(host);
    expect(run.failed.map((r) => [r.service, r.step])).toEqual([["jellyfin", "port"]]);
    expect(host.opens(8096)).toBe("loge-caddy");
    expect(leftOut(planned().store)).toEqual([48096]);
  });
});

describe("an Apply that lost the run lock while it made the front door anew", () => {
  it.each(["rename", "create", "stop", "start", "exec"] as const)("after %s: it touches nothing more", async (at) => {
    const host = new Host();
    yaml(PLAIN);
    await apply(host);
    yaml(MORE);
    let lost = false;
    let after: string[] = [];
    const real = host.docker[at] as (...x: unknown[]) => Promise<unknown>;
    Object.assign(host.docker, {
      [at]: async (...x: [string | ContainerSpec, ...unknown[]]) => {
        const name = typeof x[0] === "string" ? (host.at(x[0])?.name ?? "") : x[0].name;
        const r = await real(...x);
        if (/caddy/.test(name)) {
          lost = true;
          after = [...host.did];
        }
        return r;
      },
    });
    const check = () => {
      if (lost) throw new LockLostError(undefined);
    };
    await expect(apply(host, check)).rejects.toBeInstanceOf(LockLostError);
    expect(host.did).toEqual(after);
  });
});

describe("an Apply that was cut short while it made the front door anew", () => {
  /** Stops the run for good (as a power cut would) before this call on Caddy or its old container. */
  async function cut(host: Host, before: "create" | "stop" | "start" | "exec" | "remove") {
    const real = { ...host.docker };
    const dead = () => new Promise<never>(() => {});
    const armed = (id: string) => /caddy/.test(host.at(id)?.name ?? id);
    let reached = () => {};
    const there = new Promise<void>((r) => {
      reached = r;
    });
    Object.assign(host.docker, {
      [before]: async (x: string | ContainerSpec) => {
        if (!armed(typeof x === "string" ? x : x.name)) return (real[before] as (x: unknown) => Promise<unknown>)(x);
        reached();
        return dead();
      },
    });
    void apply(host);
    await there;
    Object.assign(host.docker, real);
  }

  it.each(["create", "stop", "start", "exec", "remove"] as const)(
    "before %s: the next one puts it right",
    async (at) => {
      const host = new Host();
      yaml(PLAIN);
      await apply(host);
      yaml(MORE);
      await cut(host, at);
      expect(host.boxes.filter((b) => b.name === "loge-caddy-before")).toHaveLength(1);

      expect((await apply(host)).failed).toEqual([]);
      expect(own(host).filter((n) => n.includes("caddy"))).toEqual(["loge-caddy"]);
      expect(host.opens(AUDIOBOOKS)).toBe("loge-caddy");
      expect(host.opens(8096)).toBe("loge-caddy");
    },
  );
});

it("an install without a taken port keeps the container it has: same hash", () => {
  yaml(MORE, { access: { mode: "tailscale", tailscale: {} } });
  const { config, secrets } = planned();
  const caddy = services(config, secrets).find((s) => s.id === "caddy");
  expect(specHash(caddy?.front?.without(new Set()) as never)).toBe(specHash(caddy as never));
  // taken for Tailscale only: the service still opens at home
  const without = caddy?.front?.without(new Set([43378]));
  expect(Object.keys(without?.ports ?? {})).toContain(`0.0.0.0:${AUDIOBOOKS}`);
  expect(Object.keys(without?.ports ?? {})).not.toContain("127.0.0.1:43378");
});
