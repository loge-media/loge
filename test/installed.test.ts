// `loge apply` from an image of another release than the installed one (#52): it must not switch the services' versions.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Service, versions } from "../src/catalog.ts";
import { parseConfig } from "../src/config.ts";
import type { Docker } from "../src/docker.ts";
import { run } from "../src/engine.ts";
import { checkRelease, recordRelease } from "../src/installed.ts";
import { Store } from "../src/secrets.ts";
import { finishPlan, type Plan } from "../src/update.ts";

const h = vi.hoisted(() => ({ docker: {} as Record<string, unknown>, me: undefined as unknown }));
vi.mock("../src/docker.ts", async (original) => ({
  ...(await original<typeof import("../src/docker.ts")>()),
  Docker: class {
    constructor() {
      Object.assign(this, h.docker);
    }
  },
}));
vi.mock("../src/releases.ts", async (original) => ({
  ...(await original<typeof import("../src/releases.ts")>()),
  self: async () => h.me,
}));

let dir: string;
let store: Store;
let touched: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loge-installed-"));
  store = new Store(dir);
  touched = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

interface Box {
  id: string;
  image?: string;
  cmd?: string[];
  running?: boolean;
  source?: string;
  helper?: boolean;
}
const ENTRY = ["node", "/app/src/main.ts"];
/** Docker with these controllers, services and volumes (name → holds data), seen from a one-off container of image "me". */
function world(o: { boxes?: Box[]; services?: string[]; volumes?: Record<string, boolean> } = {}): Docker {
  const boxes = [{ id: "cli", image: "sha256:me", cmd: ["apply"] } as Box, ...(o.boxes ?? [])];
  const volumes = o.volumes ?? {};
  const touch = (what: string) => async () => {
    touched.push(what);
    throw new Error(`${what} in a test`);
  };
  h.me = { name: "cli", image: "loge", imageId: "sha256:me", dataSource: "loge-data", raw: { Id: "cli" } };
  h.docker = {
    call: async () =>
      boxes.map((b) => ({
        Id: b.id,
        State: b.running === false ? "exited" : "running",
        Labels: b.helper ? { "loge.helper": "true" } : {},
        Mounts: [{ Type: "volume", Name: b.source ?? "loge-data", Destination: "/data" }],
      })),
    inspect: async (id: string) => {
      const b = boxes.find((x) => x.id === id);
      return (
        b && {
          Id: id,
          Name: `/${id}`,
          Image: b.image ?? "sha256:other",
          Config: { Entrypoint: ENTRY, Cmd: b.cmd ?? ["serve"], Env: [] },
          State: { Running: b.running !== false },
          NetworkSettings: { Networks: { bridge: { IPAddress: "192.168.1.10" } } },
        }
      );
    },
    listContainers: async () => (o.services ?? []).map((s) => ({ Id: s, Labels: { "loge.service": s } })),
    listVolumes: async () => Object.keys(volumes).map((Name) => ({ Name })),
    hasVolume: async (v: string) => v in volumes,
    hasImage: async () => true,
    runOnce: async (_i: string, _c: string[], b: string[]) => ({
      code: 0,
      output: `entries:${volumes[b[0]?.split(":")[0] ?? ""] ? "app.db" : ""}`,
    }),
    ping: touch("ping"),
    info: touch("info"),
    ensureNetwork: touch("network"),
    pull: touch("pull"),
    create: touch("create"),
    remove: touch("remove"),
    stop: touch("stop"),
  };
  return h.docker as unknown as Docker;
}
const answers = (version?: string) =>
  vi.stubGlobal("fetch", async () => {
    if (!version) throw new Error("refused");
    return new Response(JSON.stringify({ version }));
  });
const RADARR = "loge-radarr-config";
const existing = { services: ["radarr"], volumes: { [RADARR]: true } };
const check = (docker: Docker) => checkRelease(docker, dir, store, async () => h.me as never);
const radarr = (vol = RADARR): Service => ({
  id: "radarr",
  plugin: "core",
  spec: { image: "r:2", mounts: [`${vol}:/config`] },
});

describe("with a controller on the same data", () => {
  it("`loge apply` of another release stops before it changes anything", async () => {
    world({ ...existing, boxes: [{ id: "loge" }] });
    answers("0.0.1");
    const cfg = parseConfig({ version: 1, storage: { media: "/srv/media", downloads: "/srv/media/dl" } });
    await expect(run(dir, cfg, () => {}, false, { cli: true })).rejects.toThrow(
      /the container loge runs Loge 0\.0\.1; nothing was changed/,
    );
    expect(touched).toEqual([]);
    expect(store.get("loge.release")).toBeUndefined();
  });

  it("passes with the same image, or another image of the same release", async () => {
    answers(undefined);
    expect(await check(world({ ...existing, boxes: [{ id: "loge", image: "sha256:me" }] }))).toBeUndefined();
    answers(versions.loge);
    expect(await check(world({ ...existing, boxes: [{ id: "loge" }] }))).toBeUndefined();
  });

  it("stops when a different image does not answer or is stopped, whatever was recorded", async () => {
    recordRelease(store);
    answers(undefined);
    await expect(check(world({ ...existing, boxes: [{ id: "loge" }] }))).rejects.toThrow("another image");
    answers(versions.loge);
    const stopped = world({ ...existing, boxes: [{ id: "loge", running: false }] });
    await expect(check(stopped)).rejects.toThrow("another image");
  });

  it("the running one counts, not the stopped one from before an update", async () => {
    answers(undefined);
    const boxes = [
      { id: "loge-previous", running: false },
      { id: "loge", image: "sha256:me" },
    ];
    expect(await check(world({ ...existing, boxes }))).toBeUndefined();
  });

  it("ignores other one-off commands, helpers and controllers of other data", async () => {
    recordRelease(store);
    answers("0.0.1");
    const boxes = [
      { id: "doc", cmd: ["doctor"] },
      { id: "help", helper: true },
      { id: "second", source: "other-data" },
    ];
    expect(await check(world({ ...existing, boxes }))).toBeUndefined();
  });
});

describe("without a controller", () => {
  it("a first install passes and is recorded", async () => {
    expect(await check(world())).toBeUndefined();
    expect(store.get("loge.release")).toBe(versions.loge);
  });

  it("a recorded release decides, else the last finished update", async () => {
    recordRelease(store);
    expect(await check(world(existing))).toBeUndefined();
    store.set("loge.release", "0.0.1");
    await expect(check(world(existing))).rejects.toThrow("belong to Loge 0.0.1; nothing was changed");
    // containers removed by hand, data still there
    await expect(check(world({ volumes: existing.volumes }))).rejects.toThrow("belong to Loge 0.0.1");
    store.set("loge.release", undefined);
    finishPlan(dir, { kind: "update", from: "0.0.1", to: "0.0.2", swapped: true, log: [] } as unknown as Plan, "done");
    await expect(check(world(existing))).rejects.toThrow("belong to Loge 0.0.2");
  });

  it("an install that nothing is known of may be applied, but no data gets another image", async () => {
    const refuse = await check(world({ ...existing, volumes: { [RADARR]: true, "loge-empty-config": false } }));
    expect(store.get("loge.release")).toBeUndefined();
    await expect(refuse?.(radarr(), "radarr")).rejects.toThrow("nothing tells which release");
    await expect(refuse?.(radarr())).rejects.toThrow("nothing tells which release");
    await expect(refuse?.(radarr("loge-empty-config"))).resolves.toBeUndefined();
    await expect(refuse?.(radarr("loge-new-config"))).resolves.toBeUndefined();
  });
});
