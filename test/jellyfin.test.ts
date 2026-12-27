import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../src/ctx.ts";
import { apiKeyStep, gelato, libraries, ready, wizard } from "../src/wire/jellyfin.ts";

const ctx = { url: () => "http://jellyfin:8096" } as unknown as Ctx;
const page = () => new Response("<!DOCTYPE html><html>starting</html>", { status: 503 });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Jellyfin while it starts", () => {
  it("waits until the API stops answering 503, whatever /health says", async () => {
    const answers = [page(), page(), new Response("{}", { status: 200 })];
    const fetch = vi.fn(async (_url: string) => answers.shift() ?? new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    await ready(ctx, 1000, 1);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch.mock.calls[0]?.[0]).toBe("http://jellyfin:8096/Startup/Configuration");
  });

  // measured on Jellyfin 12.2 after a restart: 2 s in which only the pages behind the login answer
  it("waits on while the server asks for a login already but still loads", async () => {
    const stages = [
      { startup: 503, info: 200 }, // the stand-in while the database changes
      { startup: 401, info: 503 }, // the real server, loading
      { startup: 401, info: 200 },
    ];
    let looks = 0;
    const fetch = vi.fn(async (url: string | URL | Request) => {
      const startup = String(url).endsWith("/Startup/Configuration");
      const stage = stages[Math.min(startup ? looks++ : looks - 1, 2)] as (typeof stages)[number];
      const status = startup ? stage.startup : stage.info;
      return new Response(status === 200 ? JSON.stringify({ StartupWizardCompleted: true }) : "loading", { status });
    });
    vi.stubGlobal("fetch", fetch);
    await ready(ctx, 1000, 1);
    expect(looks).toBe(3);
    expect((await wizard(ctx)).detail).toBe("wizard already completed");
  });

  it("gives up with a message that says what it waited for", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => page()),
    );
    await expect(ready(ctx, 20, 1)).rejects.toThrow(/Jellyfin API \(the server is still starting\)/);
  });

  it("takes a finished wizard (the API answers 401 there) as ready and does not run it again", async () => {
    const fetch = vi.fn(async (url: string | URL | Request) =>
      String(url).endsWith("/Startup/Configuration")
        ? new Response("", { status: 401 })
        : new Response(JSON.stringify({ StartupWizardCompleted: true }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetch);
    expect((await wizard(ctx)).detail).toBe("wizard already completed");
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe("Jellyfin API key", () => {
  it("says so when the stored key was unknown to this Jellyfin and had to be replaced", async () => {
    const kept = new Map([["jellyfin.apikey", "old"]]);
    const c = {
      url: () => "http://jellyfin:8096",
      config: { admin: { user: "admin" } },
      secrets: {
        has: (n: string) => kept.has(n),
        get: (n: string) => kept.get(n),
        set: (n: string, v: string) => kept.set(n, v),
        servicePassword: () => "pw",
        legacyPassword: () => undefined,
      },
    } as unknown as Ctx;
    const jellyfin = async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      const auth = String(((init?.headers ?? {}) as Record<string, string>).Authorization);
      if (path === "/System/Info") return new Response("{}", { status: auth.includes('Token="new"') ? 200 : 401 });
      if (path === "/Users/AuthenticateByName") return new Response(JSON.stringify({ AccessToken: "session" }));
      return new Response(JSON.stringify({ Items: [{ AppName: "loge", AccessToken: "new" }] }));
    };
    vi.stubGlobal("fetch", vi.fn(jellyfin));
    expect(await apiKeyStep(c)).toMatchObject({ status: "done", detail: expect.stringMatching(/^replaced/) });
    expect(kept.get("jellyfin.apikey")).toBe("new");
    expect(await apiKeyStep(c)).toMatchObject({ status: "ok", detail: "valid" });
  });
});

describe("Gelato's libraries", () => {
  /** A Jellyfin that knows a library's folder only after a scan that found something in it. */
  const setup = (adopted = false) => {
    const dir = mkdtempSync(join(tmpdir(), "loge-gelato-"));
    const calls: string[] = [];
    const folders: { Name: string; Locations: string[] }[] = [];
    let config: Record<string, unknown> = {};
    let scans = 0;
    const fail = { scan: false, status: "Completed" };
    /** What Jellyfin lists in its libraries' folders, and whether it scans right now. */
    const known: string[] = [];
    const task = { running: false };
    const state: Record<string, unknown> = {};
    const jellyfin = async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? (init?.body ? "POST" : "GET");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const answer = (x: unknown) => new Response(JSON.stringify(x));
      if (method === "POST") calls.push(u.pathname);
      if (u.pathname === "/Plugins") return answer([{ Name: "Gelato", Id: "g", Version: "1", Status: "Active" }]);
      if (u.pathname === "/Library/VirtualFolders") {
        if (method === "GET") return answer(folders);
        if (method === "DELETE") {
          calls.push(`remove ${u.searchParams.get("name")}`);
          folders.splice(
            folders.findIndex((f) => f.Name === u.searchParams.get("name")),
            1,
          );
          return new Response(null, { status: 204 });
        }
        folders.push({ Name: u.searchParams.get("name") ?? "", Locations: [u.searchParams.get("paths") ?? ""] });
        return new Response(null, { status: 204 });
      }
      if (u.pathname === "/Library/Refresh") {
        if (fail.scan) return new Response(null, { status: 500 });
        scans++;
        return new Response(null, { status: 204 });
      }
      if (u.pathname === "/ScheduledTasks")
        return answer([
          {
            Key: "RefreshLibrary",
            State: task.running ? "Running" : "Idle",
            LastExecutionResult: { EndTimeUtc: `scan ${scans}`, Status: fail.status },
          },
        ]);
      if (u.pathname === "/Library/PhysicalPaths") return answer(known);
      if (u.pathname === "/Plugins/g/Configuration") {
        if (method === "GET") return answer(config);
        config = body;
        return new Response(null, { status: 204 });
      }
      return new Response("{}", { status: 200 });
    };
    vi.stubGlobal("fetch", vi.fn(jellyfin));
    const exec = vi.fn(async (_id: string, _cmd: string[], _user?: string) => ({ code: 0, output: "" }));
    const c = {
      url: () => "http://jellyfin:8096",
      config: { content: ["movies", "series"], ...(adopted ? { adopt: { jellyfin: { container: "x" } } } : {}) },
      store: {
        get: (k: string) => (k.startsWith("jellyfin.gelato") ? state[k] : { jellyfin: { onNetwork: true } }),
        set: (k: string, v: unknown) => {
          state[k] = v;
        },
      },
      secrets: { has: () => true, get: () => "key" },
      container: () => "box",
      docker: { exec },
      log: () => {},
    } as unknown as Ctx;
    const native = { ...c, native: { dataDir: () => dir, restart: async () => {} } } as unknown as Ctx;
    return { c, native, dir, calls, exec, folders, fail, known, task, state };
  };
  const SCAN = "/Library/Refresh";
  const CONFIG = "/Plugins/g/Configuration";

  it("scans its new folders before Gelato is configured, so that the first search finds something", async () => {
    const { native, dir, calls } = setup();
    expect(await gelato(native, "http://aio/manifest.json")).toMatchObject({ status: "done" });
    expect(calls).toEqual(["/Library/VirtualFolders", "/Library/VirtualFolders", SCAN, CONFIG]);
    // an empty folder is passed over by the scan
    expect(readFileSync(join(dir, "gelato", "movies", "stub.txt"), "utf8")).toMatch(/seed file created by Gelato/);
    calls.length = 0;
    expect(await gelato(native, "http://aio/manifest.json")).toMatchObject({ status: "ok" });
    expect(calls).toEqual([]);
  });

  it("on a server starts the scan without waiting for it, and only while Jellyfin does not know the stream folders", async () => {
    // Gelato skips every search until Jellyfin knows its folders, which takes a scan of all libraries
    for (const adopted of [false, true]) {
      const { c, calls, exec, known } = setup(adopted);
      const t0 = Date.now();
      expect(await gelato(c, "http://aio/manifest.json")).toMatchObject({
        status: "done",
        detail: expect.stringContaining("library scan started"),
      });
      // after the configuration, which seeds the folders
      expect(calls).toEqual(["/Library/VirtualFolders", "/Library/VirtualFolders", CONFIG, SCAN]);
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(exec.mock.calls.map((x) => x[1][0])).toEqual(["mkdir"]);
      known.push("/config/gelato/movies", "/config/gelato/series");
      calls.length = 0;
      expect(await gelato(c, "http://aio/manifest.json")).toMatchObject({ status: "ok" });
      expect(calls).toEqual([]);
    }
  });

  it("on a server set up before the scan was part of it, starting the scan is not a change", async () => {
    // the final test runs an Apply that must find nothing left to change
    const { c, calls, known } = setup();
    known.push("/config/gelato/movies", "/config/gelato/series");
    await gelato(c, "http://aio/manifest.json");
    known.length = 0; // everything is set, only the scan never ran
    calls.length = 0;
    expect(await gelato(c, "http://aio/manifest.json")).toEqual({
      status: "ok",
      detail: "manifest + stream libraries, library scan started",
    });
    expect(calls).toEqual([SCAN]);
  });

  it("on a server starts no second scan while one runs, nor again within hours when one did not help", async () => {
    const { c, calls, task } = setup();
    task.running = true;
    await gelato(c, "http://aio/manifest.json");
    expect(calls).not.toContain(SCAN);
    task.running = false;
    calls.length = 0;
    await gelato(c, "http://aio/manifest.json");
    expect(calls).toEqual([SCAN]);
    calls.length = 0;
    expect(await gelato(c, "http://aio/manifest.json")).toMatchObject({ status: "ok" });
    expect(calls).toEqual([]);
  });

  it("scans on the next Apply when the scan failed after the folders were added", async () => {
    const { native, calls, fail } = setup();
    fail.scan = true;
    await expect(gelato(native, "http://aio/manifest.json")).rejects.toThrow();
    fail.scan = false;
    calls.length = 0;
    await gelato(native, "http://aio/manifest.json");
    expect(calls).toEqual([SCAN, CONFIG]);
  });

  it("scans again on the next Apply when the scan was accepted and then failed", async () => {
    const { native, calls, fail } = setup();
    fail.status = "Failed";
    await expect(gelato(native, "http://aio/manifest.json")).rejects.toThrow(/ended as "Failed"/);
    fail.status = "Completed";
    calls.length = 0;
    await gelato(native, "http://aio/manifest.json");
    expect(calls).toEqual([SCAN, CONFIG]);
  });

  it("follows Loge Desktop's data folder when that was moved", async () => {
    const { native, dir, calls, folders } = setup();
    folders.push({ Name: "Movies (Stream)", Locations: ["/old/place/gelato/movies"] });
    // the user's own, however much they look alike
    folders.push({ Name: "Mine", Locations: ["/elsewhere/gelato/movies"] });
    folders.push({ Name: "Shows (Stream)", Locations: ["/a/gelato/series", "/tv"] });
    folders.push({ Name: "Own films", Locations: ["/films"] });
    await gelato(native, "http://aio/manifest.json");
    expect(calls.filter((x) => x.startsWith("remove"))).toEqual(["remove Movies (Stream)"]);
    const at = folders.flatMap((f) => f.Locations);
    expect(at).toContain(join(dir, "gelato", "movies"));
    expect(at).toContain("/films");
    expect(at).not.toContain("/old/place/gelato/movies");
  });
});

describe("removing a stream library that is no longer wanted (#16)", () => {
  /** Streaming is off: the Gelato library has to go, the local ones stay. */
  const setup = (deleteStatus: number) => {
    const deletes: { url: URL; init?: RequestInit }[] = [];
    const folders = [
      { Name: "Movies", Locations: ["/media/Movies"] },
      { Name: "Shows", Locations: ["/media/TV"] },
      { Name: "Movies (Stream)", Locations: ["/config/gelato/movies"] },
      { Name: "Shows (Stream)", Locations: ["/config/gelato/series"] },
    ];
    const keyChecks: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(String(url));
        if (u.pathname === "/System/Info") {
          keyChecks.push(u.pathname);
          return new Response("{}");
        }
        if (init?.method === "DELETE") {
          deletes.push({ url: u, init });
          return deleteStatus === 204
            ? new Response(null, { status: 204 })
            : new Response(JSON.stringify({ message: "the library is being scanned" }), { status: deleteStatus });
        }
        return new Response(JSON.stringify(folders));
      }),
    );
    const c = {
      url: () => "http://jellyfin:8096",
      config: {
        content: ["movies", "series"],
        plugins: ["downloads"],
        storage: { media: "/srv/media", downloads: "/srv/media/downloads" },
      },
      secrets: { has: () => true, get: () => "key" },
    } as unknown as Ctx;
    return { c, deletes, keyChecks };
  };

  it("sends a DELETE with a timeout and without following redirects", async () => {
    const { c, deletes, keyChecks } = setup(204);
    expect(await libraries(c)).toMatchObject({
      status: "done",
      detail: "removed Movies (Stream), removed Shows (Stream)",
    });
    expect(deletes).toHaveLength(2);
    expect(keyChecks).toHaveLength(1); // the API key is checked once for the whole step
    expect(deletes[0]?.url.pathname).toBe("/Library/VirtualFolders");
    expect(deletes[0]?.url.searchParams.get("name")).toBe("Movies (Stream)");
    expect(deletes[0]?.init?.redirect).toBe("manual");
    expect(deletes[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("fails in the usual form, without the query string, when Jellyfin refuses", async () => {
    const { c } = setup(500);
    const err = await libraries(c).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toBe("DELETE /Library/VirtualFolders → 500 the library is being scanned");
    expect(err?.message).not.toMatch(/name=|refreshLibrary|Stream/);
  });
});
