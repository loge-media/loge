// The settings of Loge's own Bazarr (src/wire/bazarr.ts) against one that keeps what it is sent.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { Store } from "../src/secrets.ts";
import { adopted, readsAsNumber, setup } from "../src/wire/bazarr.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

function bazarr() {
  const settings: Record<string, Record<string, unknown>> = { general: {}, auth: {}, analytics: { enabled: true } };
  let profiles: unknown[] = [];
  const languages = ["en", "de", "fr"].map((code2) => ({ code2, enabled: false }));
  const forms: URLSearchParams[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/languages/profiles")) return Response.json(profiles);
    if (path.endsWith("/system/languages")) return Response.json(languages);
    if (init?.method !== "POST") return Response.json(settings);
    const form = new URLSearchParams(String(init.body));
    forms.push(form);
    if (form.has("languages-enabled"))
      for (const l of languages) l.enabled = form.getAll("languages-enabled").includes(l.code2);
    for (const [k, v] of form) {
      const [, section = "", key = ""] = k.split("-");
      if (k === "languages-profiles") profiles = JSON.parse(v) as unknown[];
      else if (k.startsWith("settings-"))
        settings[section] = { ...settings[section], [key]: v === "true" ? true : v === "false" ? false : v };
    }
    return new Response(null, { status: 204 });
  });
  return { settings, forms };
}

function context(adopt = {}): Ctx {
  const config = parseConfig({
    version: 1,
    storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
    mode: "download",
    plugins: ["core", "downloads", "subtitles"],
    admin: { passwordFile: "/nonexistent" },
    adopt,
  });
  const store = new Store(mkdtempSync(join(tmpdir(), "loge-bazarr-")));
  const secrets = new Secrets(store, config);
  for (const k of ["sonarr", "radarr", "bazarr"]) secrets.set(`${k}.apikey`, `${k}key`);
  const docker = { readFile: async () => Buffer.from("auth:\n  apikey: bazarrkey\n") } as unknown as Docker;
  return { config, store, secrets, docker, url: (s) => `http://${s}`, container: () => "box", log: () => {} };
}

it("switches Bazarr's usage statistics off, once", async () => {
  const { settings, forms } = bazarr();
  const ctx = context();
  expect((await setup(ctx)).status).toBe("done");
  expect(forms[0]?.get("settings-analytics-enabled")).toBe("false");
  expect(settings.analytics).toEqual({ enabled: false });
  expect((await setup(ctx)).status).toBe("ok");
  expect(forms).toHaveLength(1);
});

it("leaves them as they are in the user's own Bazarr", async () => {
  const { settings, forms } = bazarr();
  settings.general = { use_sonarr: true, use_radarr: true };
  settings.sonarr = { apikey: "sonarrkey" };
  settings.radarr = { apikey: "radarrkey" };
  const theirs = { jellyfin: "jf", sonarr: "tv", radarr: "films" };
  const ctx = context({
    ...Object.fromEntries(Object.entries(theirs).map(([k, container]) => [k, { container }])),
    bazarr: { container: "subs", languageProfile: true },
  });
  expect((await adopted(ctx)).status).toBe("done"); // the language profile it asked for
  expect(forms).toHaveLength(1);
  expect(forms[0]?.has("settings-analytics-enabled")).toBe(false);
  expect(settings.analytics).toEqual({ enabled: true });
});

it("knows the host names that Bazarr reads as a number (#248)", () => {
  for (const h of ["4251246e9407", "9559998582e8", "123456789012", "12E34"]) expect(readsAsNumber(h)).toBe(true);
  for (const h of ["4251246f9407", "e12345678901", "12345678901e", "1e2e3", "bazarr", "subs", ""])
    expect(readsAsNumber(h)).toBe(false);
});

describe("the user's own Bazarr that does not take the settings", () => {
  function refusing(hostname: string) {
    // connected to Loge's Sonarr and Radarr already; only the language profile it asked for is left to save
    const settings = {
      general: { use_sonarr: true, use_radarr: true },
      sonarr: { apikey: "sonarrkey" },
      radarr: { apikey: "radarrkey" },
    };
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/languages/profiles")) return Response.json([]);
      if (path.endsWith("/system/languages")) return Response.json([{ code2: "en", enabled: false }]);
      if (init?.method === "POST") return new Response("Internal Server Error", { status: 500 });
      return Response.json(settings);
    });
    const ctx = context({
      jellyfin: { container: "jf" },
      sonarr: { container: "tv" },
      radarr: { container: "films" },
      bazarr: { container: "subs", languageProfile: true },
    });
    ctx.store.set("adopt.resolved", { bazarr: { service: "bazarr", container: "abc123", name: "subs" } });
    const inspected: string[] = [];
    ctx.docker = {
      inspect: async (id: string) => {
        inspected.push(id);
        return { Id: id, Config: { Labels: {}, Hostname: hostname } };
      },
    } as unknown as Docker;
    return { ctx, inspected };
  }

  it("says so when its host name reads as a number", async () => {
    const { ctx, inspected } = refusing("9559998582e8");
    await expect(adopted(ctx)).rejects.toThrow(/host name 9559998582e8 reads as a number.*--hostname/);
    expect(inspected).toEqual(["abc123"]);
  });

  it("passes the error on as it is otherwise", async () => {
    const { ctx } = refusing("subs");
    const err = await adopted(ctx).catch((e: Error) => e);
    expect(String(err)).not.toMatch(/host name/);
    expect(String(err)).toMatch(/500/);
  });
});
