// Old images go after a good Apply (#26): only what Loge pulled, and nothing that a container or a way back needs.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { versions } from "../src/catalog.ts";
import { type Docker, DockerError } from "../src/docker.ts";
import { pruneImages, pullOwn } from "../src/images.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loge-images-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const PIN = versions.images.jellyfin as string;
const OLD = "jellyfin/jellyfin:1.0";
const idOf = (ref: string) => `sha256:${ref}`;

/** A host with these images (name → id) and containers. */
function host(images: string[] = [], containers: { Image: string; ImageID: string }[] = []) {
  const byRef = new Map(images.map((r) => [r, idOf(r)]));
  const errors = new Map<string, Error>();
  const deleted: string[] = [];
  const docker = {
    hasImage: async (r: string) => byRef.has(r),
    pull: async (r: string) => void byRef.set(r, idOf(r)),
    call: async (_m: string, path: string) => ({ Id: byRef.get(decodeURIComponent(path.split("/")[2] ?? "")) }),
    listContainers: async () => containers,
    listImages: async () =>
      [...new Set(byRef.values())].map((Id) => ({
        Id,
        RepoTags: [...byRef].filter(([, i]) => i === Id).map(([r]) => r),
        Size: 100,
      })),
    removeImage: async (r: string) => {
      const e = errors.get(r);
      if (e) throw e;
      deleted.push(r);
      byRef.delete(r);
    },
  } as unknown as Docker;
  return { docker, byRef, errors, deleted, containers };
}
const pull = async (h: ReturnType<typeof host>, ...refs: string[]) => {
  for (const r of refs) await pullOwn(h.docker, dir, r);
};
const prune = (h: ReturnType<typeof host>, ...keep: string[]) => pruneImages(h.docker, dir, keep);
const noted = () => Object.keys(JSON.parse(readFileSync(join(dir, "update/images.json"), "utf8")));
/** A copy from before an update, as src/update-copy.ts makes it. */
const copy = (name: string, state: unknown) => {
  mkdirSync(join(dir, "update", name, "data"), { recursive: true });
  writeFileSync(
    join(dir, "update", name, "data/state.json"),
    typeof state === "string" ? state : JSON.stringify(state),
  );
};

it("removes what Loge pulled for an earlier version, and forgets it", async () => {
  const h = host();
  await pull(h, OLD, PIN);
  expect(await prune(h)).toEqual({ removed: [OLD], bytes: 100 });
  expect(noted()).toEqual([PIN]);
  expect(await prune(h)).toEqual({ removed: [], bytes: 0 });
});

it("leaves what was there before, also of a repository Loge uses", async () => {
  const h = host([OLD, "caddy:2-alpine"]);
  await pull(h, OLD);
  expect((await prune(h)).removed).toEqual([]);
  expect([...h.byRef.keys()]).toEqual([OLD, "caddy:2-alpine"]);
});

it("leaves an image that was pulled again or got another name", async () => {
  const h = host();
  await pull(h, OLD, "seerr:1");
  h.byRef.set(OLD, "sha256:newer");
  h.byRef.set("mine:keep", idOf("seerr:1"));
  expect((await prune(h)).removed).toEqual([]);
});

it("leaves what any container uses, by name or by id", async () => {
  const h = host();
  await pull(h, OLD, "seerr:1", "radarr:1");
  h.containers.push({ Image: OLD, ImageID: "x" }, { Image: "sha256:short", ImageID: idOf("seerr:1") });
  expect((await prune(h)).removed).toEqual(["radarr:1"]);
});

it("leaves the pins, the release on offer and what a copy ran on", async () => {
  const h = host();
  await pull(h, PIN, OLD, "seerr:1", "r/loge:0.0.1", "r/loge:0.0.2", "r/loge:99.0.0", "r/loge:98.0.0");
  copy("0.0.2-x", { "image.jellyfin": OLD, "loge.release": "0.0.2" });
  expect((await prune(h, "r/loge:99.0.0")).removed).toEqual(["seerr:1", "r/loge:0.0.1", "r/loge:98.0.0"]);
});

it("removes nothing when a copy does not tell what it ran on", async () => {
  const h = host();
  await pull(h, OLD);
  for (const state of [{ "loge.release": "0.0.1" }, { "image.jellyfin": "a" }, "{ cut"]) {
    copy("b1", state);
    await expect(prune(h)).rejects.toThrow();
  }
  rmSync(join(dir, "update/b1/data/state.json"));
  await expect(prune(h)).rejects.toThrow();
  expect(h.deleted).toEqual([]);
});

it("a copy that was cut short, while it was made or removed, is no way back and stops nothing", async () => {
  const h = host();
  await pull(h, OLD, "seerr:1", "radarr:1");
  copy("0.0.2-x", { "image.jellyfin": "radarr:1", "loge.release": "0.0.2" });
  mkdirSync(join(dir, "update/0.0.3-x.part/data"), { recursive: true });
  copy("0.0.4-x.part", "{ cut");
  mkdirSync(join(dir, "update/0.0.1-x.dropped/data"), { recursive: true });
  expect((await prune(h)).removed).toEqual([OLD, "seerr:1"]);
});

it("goes on when Docker says an image is in use, and stops at any other error without forgetting it", async () => {
  const h = host();
  await pull(h, OLD, "seerr:1");
  h.errors.set(OLD, new DockerError(409, "image is being used"));
  expect((await prune(h)).removed).toEqual(["seerr:1"]);
  h.errors.set(OLD, new DockerError(500, "disk"));
  await expect(prune(h)).rejects.toThrow("disk");
  expect(noted()).toEqual([OLD]);
});

it("a damaged list means nothing is known to be Loge's", async () => {
  const h = host();
  await pull(h, OLD);
  writeFileSync(join(dir, "update/images.json"), "{ cut");
  expect((await prune(h)).removed).toEqual([]);
});
