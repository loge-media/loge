// Loge started without `-v loge-data:/data` (#8): found, said in doctor and on the pages, never a reason to stop.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inUnnamedVolume } from "../src/data-volume.ts";
import type { Docker } from "../src/docker.ts";
import { doctor } from "../src/doctor.ts";
import { buildApi } from "../src/panel/api.ts";
import type { PanelAuth } from "../src/panel/auth.ts";
import { Store } from "../src/secrets.ts";

const UNNAMED = "4f".repeat(32);
const dockerWith = (mounts: object[] | undefined) =>
  ({
    apiVersion: async () => "1.47",
    info: async () => ({ ServerVersion: "28.3.1" }),
    listContainers: async () => [],
    inspect: async () => (mounts ? { Mounts: mounts } : undefined),
  }) as unknown as Docker;
const volume = (Name: string, Destination = "/data") => ({ Type: "volume", Name, Destination });

describe("the volume /data is in", () => {
  it("is a problem only without a name", async () => {
    const at = (mounts: object[] | undefined, dir = "/data") => inUnnamedVolume(dockerWith(mounts), dir, true);
    expect(await at([volume("other"), volume(UNNAMED)])).toBe(false); // the first one at /data counts
    expect(await at([volume(UNNAMED)])).toBe(true);
    expect(await at([volume(UNNAMED)], "/data/")).toBe(true);
    expect(await at([volume("loge-data")])).toBe(false);
    expect(await at([{ Type: "bind", Source: `/srv/${UNNAMED}`, Destination: "/data" }])).toBe(false);
    expect(await at([volume(UNNAMED, "/cache")])).toBe(false);
    expect(await at([])).toBe(false);
    expect(await at(undefined)).toBe(false);
    expect(await inUnnamedVolume(dockerWith([volume(UNNAMED)]), "/data", false)).toBe(false);
  });

  it("is a failed check in doctor, once Loge has run there", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-volume-"));
    const look = async (name: string) =>
      (await doctor(dir, { docker: dockerWith([volume(name, dir)]), where: "network" })).find(
        (c) => c.name === "Data volume",
      );
    expect(await look(UNNAMED)).toBeUndefined();
    writeFileSync(join(dir, "panel.db"), "");
    expect(await look("loge-data")).toBeUndefined();
    expect(await look(UNNAMED)).toMatchObject({ ok: false });
    expect((await look(UNNAMED))?.detail).toContain("docker volume prune");
  });

  it("is told to the page of a signed-in person only, and a Docker that does not answer changes nothing", async () => {
    const state = async (unnamedVolume: () => Promise<boolean>, user?: string) => {
      const dataDir = mkdtempSync(join(tmpdir(), "loge-volume-"));
      const auth = { apiUser: async () => user, hasAdmin: () => true } as unknown as PanelAuth;
      const docker = dockerWith(undefined);
      const store = new Store(dataDir);
      const api = buildApi({ dataDir, store, docker, auth, clientIp: async () => "", unnamedVolume });
      const r = await api.request("/state");
      expect(r.status).toBe(200);
      return ((await r.json()) as { unnamedVolume: boolean }).unnamedVolume;
    };
    expect(await state(async () => true, "admin")).toBe(true);
    expect(await state(async () => true)).toBe(false);
    expect(await state(async () => false, "admin")).toBe(false);
    expect(await state(() => Promise.reject(new Error("down")), "admin")).toBe(false);
  });
});
