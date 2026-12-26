// Loge's Radarr/Sonarr entries in its own Seerr: found by host and key, kept as the default; the user's entries stay.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Endpoint } from "../src/adopt.ts";
import { parseConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { Store } from "../src/secrets.ts";
import * as seerr from "../src/wire/seerr.ts";

type Entry = Record<string, unknown> & { id: number };
afterEach(() => vi.unstubAllGlobals());

/** Seerr with these Radarr entries, set up already; saving a default takes the flag from the others of its kind. */
function world(radarr: Entry[] = [], adopted?: Partial<Endpoint>) {
  const writes: string[] = [];
  const save = (e: Entry) => {
    if (e.isDefault) for (const x of radarr) if (x.is4k === e.is4k) x.isDefault = false;
    const at = radarr.findIndex((x) => x.id === e.id);
    if (at < 0) radarr.push(e);
    else radarr[at] = e;
    return Response.json(e);
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const { hostname, pathname } = new URL(String(input));
      const method = init?.method ?? (init?.body ? "POST" : "GET");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (hostname === "radarr") return Response.json([{ id: 4, name: "Any", path: "/films" }]);
      if (hostname === "jellyfin") return Response.json(pathname === "/System/Info" ? {} : []);
      const p = pathname.replace("/api/v1/settings/", "");
      if (method !== "GET" && !p.endsWith("/sync")) writes.push(`${method} ${p}`);
      if (p === "main") return Response.json({ locale: "en", discoverRegion: "US", streamingRegion: "US" });
      if (p === "public") return Response.json({ initialized: true, mediaServerType: 2 });
      if (p === "radarr" && method === "POST")
        return save({ ...body, id: 1 + Math.max(0, ...radarr.map((x) => x.id)) });
      if (p.startsWith("radarr/")) return save({ ...body, id: Number(p.split("/")[1]) });
      return Response.json(p === "radarr" ? radarr : []);
    }),
  );
  const config = parseConfig({
    version: 1,
    storage: { media: "/srv/media", downloads: "/srv/media/dl" },
    plugins: ["core", "downloads", "requests"],
    mode: "download",
    content: ["movies"],
    ...(adopted ? { adopt: { jellyfin: { container: "jf" }, radarr: { container: "films" } } } : {}),
  });
  const store = new Store(mkdtempSync(join(tmpdir(), "loge-seerr-")));
  const secrets = new Secrets(store, config);
  for (const k of ["jellyfin", "seerr", "radarr"]) secrets.set(`${k}.apikey`, `${k}key`);
  const at = { host: "films", port: 7878, urlBase: "", onNetwork: true, ...adopted };
  if (adopted) store.set("adopt.resolved", { radarr: { service: "radarr", name: "films", ...at } });
  const ctx: Ctx = {
    config,
    store,
    secrets,
    docker: {} as Docker,
    url: (s) => `http://${s}`,
    container: () => undefined,
    log: () => {},
  };
  const run = async () => {
    writes.length = 0;
    return seerr.setup(ctx);
  };
  return { radarr, writes, run };
}

const theirs = (over: Record<string, unknown> = {}): Entry => ({
  id: 7,
  name: "Big screen",
  hostname: "films-4k",
  port: 7878,
  apiKey: "another",
  baseUrl: "",
  activeProfileId: 1,
  activeDirectory: "/films-4k",
  is4k: true,
  isDefault: true,
  ...over,
});
/** The entry as Loge adds it to an empty Seerr. */
async function added() {
  const w = world();
  expect(await w.run()).toMatchObject({ status: "done", detail: "Radarr (Any)" });
  expect(w.writes).toEqual(["POST radarr"]);
  return w;
}

describe("Loge's server entry in its own Seerr", () => {
  it("is added once, and an unchanged one is not written again", async () => {
    const w = await added();
    expect(w.radarr[0]).toMatchObject({ name: "Radarr", hostname: "radarr", apiKey: "radarrkey", isDefault: true });
    expect(await w.run()).toMatchObject({ status: "ok" });
    expect(w.writes).toEqual([]);
  });

  it("becomes the default again, and a normal server when it was made a 4K one", async () => {
    const w = await added();
    for (const wrong of [{ isDefault: false }, { is4k: true }, { baseUrl: "/old" }]) {
      Object.assign(w.radarr[0] as Entry, wrong);
      expect(await w.run()).toMatchObject({ status: "done" });
      expect(w.writes, JSON.stringify(wrong)).toEqual(["PUT radarr/1"]);
      expect(w.radarr).toMatchObject([{ isDefault: true, is4k: false, baseUrl: "" }]);
      expect(await w.run()).toMatchObject({ status: "ok" });
    }
  });

  it("is added next to the user's, which stay as they are, wherever they stand in the list", async () => {
    // another Radarr, and the same Radarr with a 4K profile
    for (const mine of [theirs(), theirs({ hostname: "radarr", apiKey: "radarrkey" })]) {
      const w = world([structuredClone(mine)]);
      await w.run();
      expect(w.writes).toEqual(["POST radarr"]);
      expect(w.radarr[0]).toEqual(mine);
      expect(w.radarr[1]).toMatchObject({ name: "Radarr", is4k: false, isDefault: true });
      expect(await w.run()).toMatchObject({ status: "ok" });
      expect(w.writes).toEqual([]);
    }
  });

  it("is found under a name the user gave it", async () => {
    const w = await added();
    Object.assign(w.radarr[0] as Entry, { name: "Films" });
    expect(await w.run()).toMatchObject({ status: "ok" });
    Object.assign(w.radarr[0] as Entry, { isDefault: false });
    await w.run();
    expect(w.writes).toEqual(["PUT radarr/1"]);
  });

  it("follows a new key, and a Radarr of the user's own that takes over, without a dead one left behind", async () => {
    const w = await added();
    Object.assign(w.radarr[0] as Entry, { apiKey: "the-old-key" });
    await w.run();
    expect(w.writes).toEqual(["PUT radarr/1"]);
    expect(w.radarr).toMatchObject([{ apiKey: "radarrkey" }]);

    const a = world([{ ...(w.radarr[0] as Entry), apiKey: "the-old-key" }], { urlBase: "/radarr" });
    await a.run();
    expect(a.writes).toEqual(["PUT radarr/1"]);
    expect(a.radarr).toMatchObject([{ hostname: "films", baseUrl: "/radarr", apiKey: "radarrkey" }]);
    expect(await a.run()).toMatchObject({ status: "ok" });
  });
});
