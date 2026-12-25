// Bazarr keeps the languages the user enabled (#33), and Bazarr and AIOStreams are set up again when their volume is gone
// (#30), against small copies of their APIs.
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import { type Ctx, Secrets } from "../src/ctx.ts";
import { Store } from "../src/secrets.ts";
import { user } from "../src/wire/aiostreams.ts";
import * as bazarr from "../src/wire/bazarr.ts";

let server: Server | undefined;
let url = "";
let writes: string[] = [];
type Answer = [status: number, data?: unknown];
let answer: (req: IncomingMessage, path: string, body: string) => Answer = () => [404];
beforeEach(async () => {
  writes = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0] ?? "";
      if (req.method !== "GET" && req.method !== "HEAD") writes.push(`${req.method} ${path}`);
      const [status, data] = answer(req, path, body);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(data === undefined ? "" : JSON.stringify(data));
    });
  });
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => void server?.close());

const base = { version: 1, storage: { media: "/srv/media", downloads: "/srv/media/downloads" } };
function context(raw: Record<string, unknown>, of?: Ctx): Ctx {
  const config = parseConfig({ ...base, ...raw });
  const store = of?.store ?? new Store(mkdtempSync(join(tmpdir(), "loge-state-")));
  const docker = { readFile: async () => Buffer.from("auth:\n  apikey: bazarrkey\n") };
  const secrets = new Secrets(store, config);
  return { config, store, secrets, docker, url: () => url, container: () => "id", log: () => {} } as unknown as Ctx;
}

describe("Bazarr", () => {
  interface Profile {
    profileId: number;
    name: string;
    items: { language: string }[];
  }
  /** Bazarr as far as Loge talks to it: `languages-enabled` replaces the whole list, like in the real one. */
  function fake() {
    const b = {
      settings: { auth: { type: null, username: "" } } as Record<string, Record<string, unknown>>,
      enabled: [] as string[],
      profiles: [] as Profile[],
      forms: [] as [string, string][][],
      /** requests for the list of languages */
      asked: 0,
      broken: false,
    };
    answer = (req, path, body) => {
      if (path === "/api/system/languages/profiles") return [200, b.profiles];
      if (path === "/api/system/languages") {
        b.asked++;
        if (b.broken) return [500, { message: "database is locked" }];
        return [200, ["de", "en", "fr", "it"].map((code2) => ({ code2, enabled: b.enabled.includes(code2) }))];
      }
      if (path !== "/api/system/settings") return [404];
      if (req.method === "GET") return [200, b.settings];
      const form = [...new URLSearchParams(body)] as [string, string][];
      b.forms.push(form);
      const languages = form.filter(([k]) => k === "languages-enabled").map(([, v]) => v);
      if (languages.length) b.enabled = languages;
      for (const [k, v] of form) {
        if (k === "languages-profiles") b.profiles = JSON.parse(v) as Profile[];
        const [, section = "", key = ""] = /^settings-([a-z]+)-(.+)$/.exec(k) ?? [];
        if (section) b.settings[section] = { ...b.settings[section], [key]: v };
      }
      return [204];
    };
    return b;
  }
  const own = (prefer: string[]) => ({
    mode: "download",
    plugins: ["core", "downloads", "subtitles"],
    presets: { language: { prefer } },
  });
  const password = (form?: [string, string][]) => form?.find(([k]) => k === "settings-auth-password")?.[1];

  it("a language the user enabled for a profile of their own stays on when the preset changes", async () => {
    const b = fake();
    const ctx = context(own(["en"]));
    expect((await bazarr.setup(ctx)).status).toBe("done");
    expect(b.enabled).toEqual(["en"]);
    b.enabled = ["en", "fr"];
    b.profiles.push({ profileId: 2, name: "Kids", items: [{ language: "fr" }] });
    expect((await bazarr.setup(context(own(["en", "de"]), ctx))).status).toBe("done");
    expect([...b.enabled].sort()).toEqual(["de", "en", "fr"]);
    expect(b.profiles.map((p) => p.name).sort()).toEqual(["Kids", "Loge"]);
  });

  it("a run with nothing to do asks for no list and writes nothing", async () => {
    const b = fake();
    const ctx = context(own(["en"]));
    await bazarr.setup(ctx);
    b.asked = 0;
    writes = [];
    expect((await bazarr.setup(ctx)).status).toBe("ok");
    expect(b.asked).toBe(0);
    expect(writes).toEqual([]);
  });

  it("nothing is written when the list cannot be read", async () => {
    const b = fake();
    b.broken = true;
    await expect(bazarr.setup(context(own(["en"])))).rejects.toThrow("database is locked");
    expect(writes).toEqual([]);
  });

  it("the user's own Bazarr keeps its languages when it gets Loge's profile", async () => {
    const b = fake();
    b.enabled = ["fr", "it"];
    const all = { jellyfin: "jf", sonarr: "tv", radarr: "films", bazarr: "subs" };
    const adopt = Object.fromEntries(Object.entries(all).map(([k, container]) => [k, { container }]));
    const ctx = context({
      ...own(["en", "it"]),
      adopt: { ...adopt, bazarr: { container: "subs", languageProfile: true } },
    });
    for (const k of ["bazarr", "sonarr", "radarr"]) ctx.secrets.set(`${k}.apikey`, `${k}key`);
    b.settings.general = { use_sonarr: true, use_radarr: true };
    b.settings.sonarr = { apikey: "sonarrkey" };
    b.settings.radarr = { apikey: "radarrkey" };
    expect((await bazarr.adopted(ctx)).status).toBe("done");
    expect(b.enabled).toEqual(["fr", "it", "en"]);
  });

  it("a config that is gone gets the password again, although state.json says it was sent", async () => {
    const first = fake();
    const ctx = context(own(["en"]));
    await bazarr.setup(ctx);
    const pw = ctx.secrets.servicePassword();
    expect(password(first.forms[0])).toBe(pw);
    const again = fake(); // its volume was removed
    expect((await bazarr.setup(ctx)).detail).toContain("login");
    expect(password(again.forms[0])).toBe(pw);
    expect((await bazarr.setup(ctx)).status).toBe("ok");
  });

  it("a password the user changed there is left alone, also when another setting differs", async () => {
    const b = fake();
    const ctx = context(own(["en"]));
    await bazarr.setup(ctx);
    b.settings.sonarr = { ...b.settings.sonarr, ip: "elsewhere" };
    expect((await bazarr.setup(ctx)).status).toBe("done");
    expect(b.forms).toHaveLength(2);
    expect(password(b.forms[1])).toBeUndefined();
  });
});

describe("AIOStreams", () => {
  const streaming = { mode: "streaming", plugins: ["core", "streaming"] };
  /** AIOStreams with its users; `check` overrides its answer to "does this user exist?". */
  function fake() {
    const a = { users: new Map<string, unknown>(), check: undefined as number | undefined };
    const meta = { ID: "tmdb-addon", NAME: "TMDB", SUPPORTED_RESOURCES: ["catalog", "meta"], OPTIONS: [] };
    answer = (req, path, body) => {
      if (path === "/api/v1/status") return [200, { data: { settings: { presets: [meta], services: {} } } }];
      if (path !== "/api/v1/user") return [404];
      if (req.method === "HEAD") {
        const uuid = new URL(req.url ?? "", url).searchParams.get("uuid") ?? "";
        return [a.check ?? (a.users.has(uuid) ? 200 : 400)];
      }
      const { config, password } = JSON.parse(body) as { config: unknown; password?: string };
      if (req.method === "POST") {
        const uuid = `user-${a.users.size + 1}-${Math.random().toString(16).slice(2)}`;
        a.users.set(uuid, { config, password });
        return [201, { data: { uuid, encryptedPassword: "enc" } }];
      }
      return [200, {}];
    };
    return a;
  }
  const stored = (ctx: Ctx) => ctx.store.get<{ uuid: string }>("aiostreams");

  it("a user it knows with the same config is left alone", async () => {
    fake();
    const ctx = context(streaming);
    expect((await user(ctx)).detail).toMatch(/created \(/);
    expect(await user(ctx)).toMatchObject({ status: "ok", detail: expect.stringContaining("config unchanged") });
    expect(writes).toEqual(["POST /api/v1/user"]);
  });

  it("a user it does not know any more is created again, with the same password", async () => {
    fake();
    const ctx = context(streaming);
    await user(ctx);
    const before = stored(ctx)?.uuid;
    const password = ctx.secrets.get("aiostreams.password");
    const a = fake(); // its volume was removed
    writes = [];
    expect(await user(ctx)).toMatchObject({
      status: "done",
      detail: expect.stringContaining("created again, AIOStreams did not know the old one"),
    });
    expect(writes).toEqual(["POST /api/v1/user"]);
    expect(stored(ctx)?.uuid).not.toBe(before);
    expect([...a.users]).toEqual([[stored(ctx)?.uuid, expect.objectContaining({ password })]]);
    expect((await user(ctx)).status).toBe("ok");
    expect(writes).toHaveLength(1);
  });

  it("any other answer fails the step and makes no second user", async () => {
    const a = fake();
    const ctx = context(streaming);
    await user(ctx);
    const before = stored(ctx);
    writes = [];
    for (const status of [500, 429, 404]) {
      a.check = status;
      await expect(user(ctx)).rejects.toThrow(`AIOStreams answered ${status}`);
    }
    expect(writes).toEqual([]);
    expect(stored(ctx)).toEqual(before);
    a.check = undefined;
    expect((await user(ctx)).status).toBe("ok");
  });
});
