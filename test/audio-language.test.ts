// The audio language of the Jellyfin accounts Loge made follows the preset, and nobody's own choice is written over.
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type Config, parseConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { steps } from "../src/plugins/index.ts";
import { Store } from "../src/secrets.ts";
import { audioLanguage } from "../src/wire/audio-language.ts";
import { ACCOUNTS_KEY } from "../src/wire/household.ts";

const servers: { close: () => void }[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});

// as Jellyfin 12.2 has it: no audio language at all, an empty one for subtitles
const DEFAULTS = { PlayDefaultAudioTrack: true, SubtitleLanguagePreference: "", SubtitleMode: "OnlyForced" };
const set = (code: string) => ({
  ...DEFAULTS,
  AudioLanguagePreference: code,
  SubtitleLanguagePreference: code,
  PlayDefaultAudioTrack: false,
});
const CULTURES = [
  { TwoLetterISOLanguageName: "de", ThreeLetterISOLanguageName: "deu" },
  { TwoLetterISOLanguageName: "fr", ThreeLetterISOLanguageName: "fra" },
  { TwoLetterISOLanguageName: "en", ThreeLetterISOLanguageName: "eng" },
];

async function jellyfin(cultures = CULTURES) {
  const users = ["admin", "Mia", "guest"].map((Name, i) => ({
    Id: String(i + 1).repeat(32),
    Name,
    Configuration: { ...DEFAULTS } as Record<string, unknown>,
  }));
  const writes: string[] = [];
  /** the next write is taken over (`lost`), or not even that, and the answer is an error */
  const state = { next: "ok" as "ok" | "lost" | "refused" };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => {
      body += d;
    });
    req.on("end", () => {
      const url = new URL(req.url ?? "", "http://x");
      const send = (status: number, data?: unknown) =>
        res
          .writeHead(status, { "Content-Type": "application/json" })
          .end(data === undefined ? "" : JSON.stringify(data));
      if (url.pathname === "/System/Info") return send(200, {});
      if (url.pathname === "/Users") return send(200, users);
      if (url.pathname === "/Localization/Cultures") return send(200, cultures);
      const u = users.find((x) => x.Id === url.searchParams.get("userId"));
      if (url.pathname !== "/Users/Configuration" || req.method !== "POST" || !u) return send(404, {});
      const how = state.next;
      state.next = "ok";
      if (how !== "refused") u.Configuration = JSON.parse(body);
      if (how !== "ok") return send(500, {});
      writes.push(u.Name);
      return send(204);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const store = new Store(mkdtempSync(join(tmpdir(), "loge-audio-")));
  const run = (prefer: string[], more: Record<string, unknown> = {}) => {
    const config = conf({ presets: { language: { prefer } }, ...more });
    const secrets = new Secrets(store, config);
    secrets.set("jellyfin.apikey", "key");
    const ctx: Ctx = {
      ...{ config, store, secrets, docker: {} as Docker },
      ...{ url: () => url, container: () => undefined, log: () => {} },
    };
    return audioLanguage(ctx);
  };
  const [admin, mia, guest] = users as [(typeof users)[0], (typeof users)[0], (typeof users)[0]];
  return { admin, mia, guest, writes, state, store, run };
}
const conf = (more: Record<string, unknown> = {}): Config =>
  parseConfig({ version: 1, storage: { media: "/srv/media", downloads: "/srv/media/dl" }, ...more });
const profiles = [{ id: "miamiamia", name: "Mia" }];

describe("the audio language in Jellyfin", () => {
  it("is set for Loge's user and the profiles, once, and for nobody else", async () => {
    const j = await jellyfin();
    j.store.set(ACCOUNTS_KEY, { miamiamia: { userId: j.mia.Id, lock: "open" } });
    expect(await j.run(["unknown", "de", "en"], { profiles })).toEqual({
      status: "done",
      detail: "admin, Mia: de first",
    });
    // every other setting went back as it was
    expect(j.admin.Configuration).toEqual(set("deu"));
    expect(j.mia.Configuration).toEqual(set("deu"));
    expect(j.guest.Configuration).toEqual(DEFAULTS);
    expect(await j.run(["de", "en"], { profiles })).toEqual({ status: "ok", detail: "de first" });
    expect(j.writes).toEqual(["admin", "Mia"]);
  });

  it("stays as it is with the original language first, or in a language Jellyfin does not list", async () => {
    const j = await jellyfin();
    expect(await j.run(["original", "en"])).toEqual({ status: "ok", detail: "the file's default track" });
    expect(await j.run(["ko"])).toMatchObject({ status: "ok", detail: expect.stringContaining("does not know") });
    expect(j.writes).toEqual([]);
  });

  it("follows the preset, and goes back to Jellyfin's defaults with it", async () => {
    const j = await jellyfin();
    await j.run(["de"]);
    expect((await j.run(["fr", "de"])).status).toBe("done");
    expect(j.admin.Configuration).toEqual(set("fra"));
    expect((await j.run(["original"])).status).toBe("done");
    expect(j.admin.Configuration).toEqual({ ...DEFAULTS, AudioLanguagePreference: "" });
    expect((await j.run(["original"])).status).toBe("ok");
    expect((await j.run(["de"])).status).toBe("done");
    expect(j.admin.Configuration).toEqual(set("deu"));
  });

  it("keeps what somebody chose in Jellyfin, before Loge set anything and after", async () => {
    for (const own of [
      { ...DEFAULTS, AudioLanguagePreference: "eng" },
      { ...DEFAULTS, SubtitleLanguagePreference: "fra" },
      { ...DEFAULTS, PlayDefaultAudioTrack: false },
      set("fra"),
    ]) {
      const j = await jellyfin();
      j.admin.Configuration = { ...own };
      expect(await j.run(["de"])).toEqual({ status: "ok", detail: "de first; kept as set in Jellyfin: admin" });
      expect(j.admin.Configuration).toEqual(own);
    }
    const j = await jellyfin();
    await j.run(["de"]);
    // also when they went back to Jellyfin's defaults
    for (const own of [set("eng"), DEFAULTS]) {
      j.admin.Configuration = { ...own };
      expect((await j.run(["fr"])).status).toBe("ok");
      expect((await j.run(["de"])).status).toBe("ok");
      expect(j.admin.Configuration).toEqual(own);
    }
    expect(j.writes).toEqual(["admin"]);
  });

  it("goes on after an Apply that broke off, whether Jellyfin had taken the change or not", async () => {
    for (const next of ["lost", "refused"] as const) {
      const j = await jellyfin();
      await j.run(["de"]);
      j.state.next = next;
      await expect(j.run(["fr"])).rejects.toThrow(/did not take/);
      await j.run(["fr"]);
      expect(j.admin.Configuration, next).toEqual(set("fra"));
      expect((await j.run(["de"])).status, next).toBe("done");
    }
  });

  it("follows an update of Jellyfin that lists the language under another code", async () => {
    const list = CULTURES.map((x) => ({ ...x }));
    const german = list[0] as (typeof CULTURES)[0];
    german.ThreeLetterISOLanguageName = "ger";
    const j = await jellyfin(list);
    await j.run(["de"]);
    expect(j.admin.Configuration).toEqual(set("ger"));
    german.ThreeLetterISOLanguageName = "deu";
    expect((await j.run(["de"])).status).toBe("done");
    expect(j.admin.Configuration).toEqual(set("deu"));
  });

  it("in an adopted Jellyfin touches only the accounts Loge added itself", async () => {
    const j = await jellyfin();
    const adopted = { plugins: ["core", "requests"], adopt: { jellyfin: { container: "media-box" } } };
    // a user "admin" that was there before Loge, and a person whose name a profile has, but not the account
    expect(await j.run(["de"], { ...adopted, profiles })).toEqual({ status: "ok", detail: "de first" });
    expect(j.writes).toEqual([]);
    j.store.set("jellyfin.logeUser", j.admin.Id);
    j.store.set(ACCOUNTS_KEY, { miamiamia: { userId: j.mia.Id, lock: "password" } });
    await j.run(["de"], { ...adopted, profiles });
    expect(j.writes).toEqual(["admin", "Mia"]);
    expect(j.guest.Configuration).toEqual(DEFAULTS);
  });

  it("is a step after the profiles, and none where Loge has no account", () => {
    const ids = (c: Config) => steps(c).map((s) => s.id);
    const all = ids(conf({ profiles }));
    expect(all.indexOf("audioLanguage")).toBeGreaterThan(all.indexOf("householdProfiles"));
    const adopt = { jellyfin: { container: "media-box" } };
    expect(ids(conf({ adopt }))).not.toContain("audioLanguage");
    expect(ids(conf({ adopt, profiles }))).toContain("audioLanguage");
  });
});
