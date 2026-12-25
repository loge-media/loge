// The settings of Loge's own Bazarr (src/wire/bazarr.ts) against one that keeps what it is sent.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import type { Docker } from "../src/docker.ts";
import { Store } from "../src/secrets.ts";
import { adopted, setup } from "../src/wire/bazarr.ts";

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
