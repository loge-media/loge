// A service that stops working during an Apply is one failure, not one per step that needs it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import type { Ctx, StepResult } from "../src/ctx.ts";
import { HttpError } from "../src/http.ts";
import { steps } from "../src/plugins/index.ts";
import { waitHealthy, watchContainers } from "../src/reconcile.ts";
import { inWords, oneCause, wire } from "../src/wire/index.ts";
import { apiKeyStep, installPlugin, ready, readyOrRestored } from "../src/wire/jellyfin.ts";
import { failedText } from "../web/src/lib/runText.ts";

const config = parseConfig({ version: 1, storage: { media: "/srv/media", downloads: "/srv/media/dl" } });
const all = steps(config);
const present = new Set(all.flatMap((s) => s.needs));
const ctx = {
  config,
  log: () => {},
  container: () => undefined,
  url: (id: string) => `http://${id}:1`,
  store: { dataDir: "/nonexistent", get: () => undefined, set: () => {} },
  secrets: { has: () => false, get: () => "x", servicePassword: () => "x", legacyPassword: () => undefined },
} as unknown as Ctx;
const CRASH = "jellyfin keeps restarting (3 restarts, last exit code 139) | log: database disk image is malformed";
const crashed: StepResult = { service: "jellyfin", step: "health", status: "failed", detail: CRASH };
const fine = (service: string): StepResult => ({ service, step: "health", status: "ok" });

afterEach(() => vi.unstubAllGlobals());

/** Jellyfin's own steps; those of the others need more of a context than there is here. */
const jellyfinOnly = new Set(["jellyfin"]);

describe("a step that failed over the network, in words", () => {
  it("sends the user to the connection when the service could not get out", () => {
    const said = "POST /api/v1/user → 400 Failed to fetch manifest for Fixture: fetch failed";
    const detail = inWords(new HttpError(400, "", said), "aiostreams", ["aiostreams"]);
    expect(detail).toMatch(
      /^Stream search \(AIOStreams\) could not reach an address on the internet\. Check the internet/,
    );
    expect(detail).toContain(said);
    expect(failedText([{ service: "aiostreams", step: "user + config", status: "failed", detail }])).toMatch(
      /Check the internet connection, then try again/,
    );
  });

  it("does not blame the internet for a service at home that gave no answer", () => {
    const e = new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 192.0.2.1:8096") });
    const detail = inWords(e, "jellyfin", ["jellyfin"]);
    expect(detail).toBe(
      "Loge got no answer from Media server (Jellyfin). It may still be starting: try again in a minute (fetch failed: connect ECONNREFUSED 192.0.2.1:8096)",
    );
    expect(failedText([{ service: "jellyfin", step: "x", status: "failed", detail }])).not.toContain("internet");
    // Radarr about its download client
    const client = new HttpError(400, "", "POST /api/v3/downloadclient → 400 Connection refused (qbittorrent:8080)");
    expect(inWords(client, "radarr", ["radarr"])).toBe(client.message);
  });

  it("leaves every other error as it is", () => {
    const e = new HttpError(400, "", "POST /api/v1/user → 400 Invalid credentials");
    expect(inWords(e, "aiostreams", ["aiostreams"])).toBe(e.message);
  });
});

describe("the wiring after a service has stopped working", () => {
  // as with "Restarting (139)" in the report: /health had answered once, every later call failed by itself
  const nobody = () =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
  const broken: Ctx = { ...ctx, broken: async () => "keeps restarting (3 restarts, last exit code 139)" };

  it("reports the service once and skips the steps that need it", async () => {
    nobody();
    const look = vi.fn(async (id: string) => (id === "jellyfin" ? crashed : fine(id)));
    const wired = await wire(broken, jellyfinOnly, jellyfinOnly, look);
    const r = oneCause([fine("jellyfin"), ...wired]);
    const failed = r.filter((x) => x.status === "failed");
    const skipped = r.filter((x) => x.status === "skipped" && x.detail === "not healthy: jellyfin");
    expect(skipped.length).toBeGreaterThan(3);
    expect(failed).toEqual([
      {
        ...crashed,
        detail: CRASH.replace(" | log", `; ${skipped.length} steps that need it were skipped | log`),
      },
    ]);
    // the row is where the service's row always is, and there is only the one
    expect(r[0]).toBe(failed[0]);
    expect(look).toHaveBeenCalledTimes(1);
  });

  it("does not wait five minutes for the API of a Jellyfin that keeps crashing", async () => {
    nobody();
    await expect(ready(broken, 300_000, 1)).rejects.toThrow(
      "jellyfin keeps restarting (3 restarts, last exit code 139)",
    );
  });

  it("looks once for a lock nobody holds, and then stops as well", async () => {
    nobody();
    const asked = vi.fn(async () => "keeps restarting (3 restarts)");
    // nothing to repair here: as with an adopted one
    const c = { ...broken, broken: asked, config: { ...config, adopt: { jellyfin: {} } } } as unknown as Ctx;
    await expect(readyOrRestored(c, 1000, 10_000, 1)).rejects.toThrow("jellyfin keeps restarting (3 restarts)");
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("does not wait for a plugin either, whether it is being downloaded or loaded", async () => {
    for (const at of ["/Packages/Installed/", "/health"]) {
      let crashes = false;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.includes(at)) crashes = true;
          if (url.endsWith("/health")) return new Response("Healthy");
          const there = at === "/health" && url.endsWith("/Plugins");
          return new Response(there ? '[{"Name":"Gelato","Version":"999.0.0.0","Status":"Restart"}]' : "[]");
        }),
      );
      const c = {
        ...broken,
        secrets: { has: () => true, get: () => "x" },
        broken: async () => (crashes ? "keeps restarting (3 restarts)" : undefined),
        container: () => "x",
        docker: { restart: async () => {} },
      } as unknown as Ctx;
      await expect(installPlugin(c, "gelato"), at).rejects.toThrow("jellyfin keeps restarting (3 restarts)");
    }
  }, 10_000);

  it("does not say that Jellyfin has forgotten Loge's key when it only cannot answer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("starting", { status: 503 })),
    );
    const secrets = { ...ctx.secrets, has: () => true } as unknown as Ctx["secrets"];
    await expect(apiKeyStep({ ...ctx, secrets })).rejects.toThrow("GET /System/Info → 503 starting");
  });

  it("leaves a step failed when the service still works, and goes on with the next", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"message":"no"}', { status: 400 })),
    );
    const look = vi.fn(async (id: string) => fine(id));
    const r = await wire(ctx, jellyfinOnly, jellyfinOnly, look);
    expect(r.filter((x) => x.status === "failed").length).toBeGreaterThan(1);
    expect(r.filter((x) => x.detail?.startsWith("not healthy"))).toEqual([]);
    expect(r.filter((x) => x.step === "health")).toEqual([]);
  });

  it("keeps a step's own failure next to the service's", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"message":"the name is taken"}', { status: 400 })),
    );
    const r = await wire(ctx, jellyfinOnly, jellyfinOnly, async () => crashed);
    expect(r.filter((x) => x.status === "failed").map((x) => x.step)).toEqual(["health", expect.any(String)]);
    expect(r.find((x) => x.status === "failed" && x.step !== "health")?.detail).toContain("the name is taken");
  });

  it("does not blame a service for what another one answered", async () => {
    const both = parseConfig({
      version: 1,
      storage: { media: "/srv/media", downloads: "/srv/media/dl" },
      mode: "streaming",
      plugins: ["core", "streaming"],
    });
    const needed = new Set(["jellyfin", "aiostreams"]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/System/Info")
          ? new Response("{}")
          : new Response('{"message":"the repository does not answer"}', { status: 500 }),
      ),
    );
    const down: StepResult = { service: "aiostreams", step: "health", status: "failed", detail: "aiostreams is gone" };
    const secrets = { ...ctx.secrets, has: () => true } as unknown as Ctx["secrets"];
    let step = "";
    const log = (l: string) => {
      step = l;
    };
    // AIOStreams goes down while Jellyfin, which works, fails over something else
    const r = await wire({ ...ctx, config: both, secrets, log }, needed, needed, async (id) =>
      id === "aiostreams" && step === "jellyfin: gelato plugin" ? down : fine(id),
    );
    expect(r).toContainEqual(down);
    const of = (name: string) => r.find((x) => x.step === name);
    expect(of("gelato plugin")).toMatchObject({ status: "failed", detail: expect.stringContaining("the repository") });
    expect(of("gelato config")).toMatchObject({ status: "skipped", detail: "not healthy: aiostreams" });
  });

  it("says it also for a service that never came up", async () => {
    const r = oneCause([crashed, ...(await wire(ctx, present, new Set(), async (id) => fine(id)))]);
    expect(r[0]?.detail).toMatch(/last exit code 139\); \d+ steps that need it were skipped \| log: database/);
    expect(oneCause([crashed])).toEqual([crashed]);
    const one: StepResult = { service: "player", step: "x", status: "skipped", detail: "not healthy: caddy, jellyfin" };
    expect(oneCause([crashed, one])[0]?.detail).toContain("; 1 step that needs it was skipped | log");
  });
});

describe("a container that answers and then crashes", () => {
  type Now = { count: number; status?: string; code?: number };
  /** Each look sees the next state; the last one stays. */
  const docker = (...seq: Now[]) => {
    let i = 0;
    return {
      inspect: async () => {
        const n = seq[Math.min(i++, seq.length - 1)] as Now;
        const Status = n.status ?? "running";
        return { State: { Running: true, Status, ExitCode: n.code ?? 0 }, RestartCount: n.count };
      },
      logs: async () => "Error: database disk image is malformed\n",
    } as never;
  };

  it("is not healthy for one answer: after a restart it has to stay up", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Healthy")),
    );
    const svc = { id: "jellyfin", health: "/health" } as never;
    const wait = (...seq: Now[]) =>
      waitHealthy({ ...ctx, docker: docker(...seq) }, [svc], new Map([["jellyfin", "x"]]), 2000, 5, 40);
    const [bad] = await wait({ count: 0 }, { count: 1, code: 139, status: "restarting" }, { count: 2 }, { count: 3 });
    // Docker says 0 while it runs again: the code it last ended with is remembered
    expect(bad?.detail).toBe(
      "jellyfin keeps restarting (3 restarts, last exit code 139) | log: Error: database disk image is malformed",
    );
    const [good] = await wait({ count: 0 }, { count: 1 });
    expect(good?.status).toBe("ok");
  });

  it("may still restart once, however often it did before", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Healthy")),
    );
    const [r] = await waitHealthy(
      { ...ctx, docker: docker({ count: 3 }, { count: 4, code: 1, status: "restarting" }, { count: 4 }) },
      [{ id: "jellyfin", health: "/health" } as never],
      new Map([["jellyfin", "x"]]),
      2000,
      5,
      40,
    );
    expect(r?.status).toBe("ok");
  });

  it("gets the time to show it stays up on top, when it came up just in time", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Healthy")),
    );
    const svc = [{ id: "jellyfin", health: "/health" } as never];
    const [r] = await waitHealthy(
      { ...ctx, docker: docker({ count: 0 }, { count: 1 }) },
      svc,
      new Map([["jellyfin", "x"]]),
      60,
      5,
      150,
    );
    expect(r?.status).toBe("ok");
  });

  it("is still known to have restarted when Docker does not answer once", async () => {
    let n = 0;
    const watch = watchContainers({
      inspect: async () => {
        if (++n === 3) throw new Error("socket hang up");
        return { State: { Running: true, Status: "running" }, RestartCount: n - 1 };
      },
    } as never);
    await watch("a");
    expect((await watch("a")).restarts).toBe(1);
    expect((await watch("a")).restarts).toBe(1);
  });

  it("does not count a restart Loge asked for", async () => {
    // Docker starts counting at 0 again
    const watch = watchContainers(docker({ count: 2 }, { count: 0 }, { count: 1 }));
    await watch("a");
    expect((await watch("a")).restarts).toBe(0);
    expect(await watch("a")).toMatchObject({ restarts: 1 });
  });
});

it("tells people about the service, not to run Apply over and over", () => {
  expect(failedText([crashed])).toBe(
    "Media server (Jellyfin) does not work, and what needs it was skipped. The red row below says why. Try again once; if that does not help, open Services and read the log there.",
  );
  expect(failedText([{ service: "jellyfin", step: "libraries", status: "failed" }])).toMatch(/^Something did not work/);
  const port = { service: "bazarr", step: "port", status: "failed" };
  expect(failedText([port, { ...port, service: "radarr" }])).toMatch(/^Something else on this server has a port/);
  // a red check: then not everything else runs
  expect(failedText([port], [{ ok: true }, { ok: false }])).toMatch(/^Something did not work/);
  // a taken port next to a service that does not run: the service is what the page starts with
  expect(failedText([port, crashed])).toMatch(/^Media server \(Jellyfin\) does not work/);
  expect(failedText([{ service: "storage", step: "media folder", status: "failed" }])).toMatch(
    /^Loge cannot use the media folder/,
  );
});
