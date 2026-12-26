// A typo in a hand-written loge.yaml (#9): named with the key that was meant, and never a reason not to run.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadConfig, parseConfig, unknownKeys, unknownKeyTexts } from "../src/config.ts";
import { doctor } from "../src/doctor.ts";

const storage = { media: "/srv/media", downloads: "/srv/downloads" };
const file = (text: string) => {
  const dir = mkdtempSync(join(tmpdir(), "loge-keys-"));
  writeFileSync(join(dir, "loge.yaml"), text);
  return { dir, path: join(dir, "loge.yaml") };
};
const TYPOS = `version: 1
acess: { mode: domain, domain: example.org }
storage: { media: /srv/media, downloads: /srv/downloads, uid: 1000, gui: 1000 }
`;

describe("unknown keys in loge.yaml", () => {
  it("are named with their path and what was probably meant, and the file still loads", () => {
    const seen: string[][] = [];
    const config = loadConfig(file(TYPOS).path, (keys) => seen.push(keys));
    expect(config.access.mode).toBe("lan");
    expect(seen).toEqual([['acess (did you mean "access"?)', 'storage.gui (did you mean "gid"?)']]);
  });

  it("are found inside lists and choices, with no guess when nothing is close", () => {
    const raw = {
      version: 1,
      storage: { ...storage, nas: { type: "nfs", server: "nas", export: "/x", usr: "dora" } },
      access: { mode: "tailscale", tailscale: { ports: { jellyfn: 443 } } },
      profiles: [{ id: "abcdefgh", name: "Dora", newTitle: "auto" }],
      somethingNew: { a: 1 },
    };
    expect(unknownKeys(raw)).toEqual([
      { path: "storage.nas.usr", meant: "user" },
      { path: "access.tailscale.ports.jellyfn", meant: "jellyfin" },
      { path: "profiles.0.newTitle", meant: "newTitles" },
      { path: "somethingNew" },
    ]);
  });

  it("are not the free fields of indexers and add-ons, nor anything in the example or a file Loge wrote", () => {
    const sources = {
      indexers: ["a", { name: "b", fields: { anything: 1, deep: { x: 1 } } }],
      streamAddons: [{ type: "c", options: { anything: true } }],
    };
    const raw = { version: 1, storage, sources, access: { mode: "tailscale" } };
    expect(unknownKeys(raw)).toEqual([]);
    expect(unknownKeys(parseConfig(raw))).toEqual([]);
    const example = fileURLToPath(new URL("../docs/example/loge.yaml", import.meta.url));
    loadConfig(example, (keys) => expect(keys).toEqual([]));
  });

  it("of adopted services still stop the file from loading, as before", () => {
    expect(() => parseConfig({ version: 1, storage, adopt: { jelyfin: { container: "x" } } })).toThrow("jelyfin");
  });

  it("are a check in doctor", async () => {
    const down = { apiVersion: () => Promise.reject(new Error("down")) } as never;
    const look = async (text: string) =>
      (await doctor(file(text).dir, { docker: down })).find((c) => c.name === "loge.yaml keys");
    expect(await look(TYPOS)).toMatchObject({ ok: false });
    expect((await look(TYPOS))?.detail).toContain('storage.gui (did you mean "gid"?)');
    expect(await look("version: 1\nstorage: { media: /srv/media, downloads: /srv/downloads }\n")).toBeUndefined();
    expect(unknownKeyTexts(parse(TYPOS))).toHaveLength(2);
  });
});
