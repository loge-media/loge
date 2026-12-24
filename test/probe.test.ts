// The final test's streaming probe against a stub Jellyfin: one bad source must not decide for all of them (#97).
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../src/ctx.ts";
import { streamProbe } from "../src/probe.ts";

vi.mock("../src/wire/jellyfin.ts", async (original) => ({
  ...(await original<typeof import("../src/wire/jellyfin.ts")>()),
  userLogin: async () => ({ AccessToken: "t", User: { Id: "u" } }),
}));

type Source = (res: ServerResponse) => void;
const film: Source = (res) => res.end(Buffer.alloc(2 * 1048576));
const placeholder: Source = (res) => res.end(Buffer.alloc(1000));
const reset: Source = (res) => void res.destroy();
/** Sends a little and then nothing more. */
const stall: Source = (res) => void res.write(Buffer.alloc(1000));
const error: Source = (res) => void res.writeHead(500).end();

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});

const FAST = { stallMs: 150, sourceMs: 1000, totalMs: 5000, knownMs: 300 };

async function probe(sources: Source[], limits = FAST) {
  const asked: number[] = [];
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "", "http://x");
    const json = (v: unknown) => res.setHeader("content-type", "application/json").end(JSON.stringify(v));
    if (url.pathname === "/Items") return json({ Items: [{ Id: "i", Name: "Fixture", ProductionYear: 1922 }] });
    if (url.pathname.endsWith("/PlaybackInfo"))
      return json({ MediaSources: sources.map((_, i) => ({ Id: String(i) })) });
    const n = Number(url.searchParams.get("mediaSourceId"));
    asked.push(n);
    sources[n]?.(res);
  });
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const log: string[] = [];
  const r = await streamProbe({ url: () => url, config: {} } as unknown as Ctx, (m) => log.push(m), limits);
  return { r, log, asked };
}

describe("streaming probe (#97)", () => {
  it("goes on to the next source after a dropped, a stalled and a failing one", async () => {
    const { r, log } = await probe([reset, stall, error, film]);
    expect(r).toMatchObject({ ok: true, detail: expect.stringContaining("source 4 delivered") });
    expect(log.join("\n")).toMatch(/source 1\/4: .*connection failed/);
    expect(log.join("\n")).toMatch(/source 2\/4: .*timeout/);
    expect(log.join("\n")).toMatch(/source 3\/4: .*HTTP 500/);
  });

  it("says what went wrong when no source plays", async () => {
    expect((await probe([placeholder, placeholder])).r).toMatchObject({
      ok: false,
      detail: expect.stringContaining("all 2 sources answered with a short placeholder"),
    });
    const { r } = await probe([stall, stall, reset]);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("none of 3 sources played (2 × timeout, 1 × connection failed)");
  });

  it("ends at its deadline", async () => {
    const t0 = Date.now();
    const { r, asked } = await probe(Array(20).fill(stall), { ...FAST, stallMs: 200, totalMs: 500 });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("stopped after");
    expect(asked.length).toBeLessThan(5);
    expect(Date.now() - t0).toBeLessThan(3000);
  });
});

/**
 * A Jellyfin whose search finds nothing until a library scan (Gelato skips every search before its folder is scanned),
 * and the AIOStreams catalog Gelato asks behind it.
 */
async function noTitle(o: {
  known?: boolean;
  scanHelps?: boolean;
  running?: boolean;
  recent?: boolean;
  manifest?: number;
  metas?: number;
  /** Jellyfin's search fails, as it does when Gelato cannot reach its catalog */
  searchFails?: boolean;
}) {
  const s = { scanned: false, scans: 0 };
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "", "http://x");
    const json = (v: unknown) => res.setHeader("content-type", "application/json").end(JSON.stringify(v));
    const p = url.pathname;
    if (p === "/System/Info") return json({});
    if (p === "/Plugins") return json([{ Name: "Gelato", Id: "g", Version: "1", Status: "Active" }]);
    if (p === "/Plugins/g/Configuration")
      return json({ Url: `${base}/stremio/user/s3cr3t/manifest.json`, MoviePath: "/config/gelato/movies" });
    if (p === "/Library/PhysicalPaths") return json(o.known ? ["/config/gelato/movies"] : ["/config/data/playlists"]);
    if (p === "/ScheduledTasks") return json([{ Key: "RefreshLibrary", State: o.running ? "Running" : "Idle" }]);
    if (p === "/Library/Refresh") {
      s.scans++;
      s.scanned = !!o.scanHelps;
      return res.writeHead(204).end();
    }
    if (p === "/Items" && o.searchFails) return res.writeHead(500).end("Error processing request.");
    if (p === "/Items") return json({ Items: s.scanned ? [{ Id: "i", Name: "Fixture", ProductionYear: 1922 }] : [] });
    if (p.endsWith("/PlaybackInfo")) return json({ MediaSources: [{ Id: "0" }] });
    if (p.startsWith("/Videos/")) return film(res);
    if (p === "/stremio/user/s3cr3t/manifest.json") {
      if (o.manifest) return res.writeHead(o.manifest).end();
      return json({ catalogs: [{ type: "movie", id: "search.movies", extra: [{ name: "search" }] }] });
    }
    if (p.startsWith("/stremio/user/s3cr3t/catalog/movie/search.movies/search="))
      return json({ metas: Array.from({ length: o.metas ?? 1 }, (_, i) => ({ id: `tt${i}` })) });
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const store = new Map<string, unknown>(o.recent ? [["jellyfin.gelatoScanStarted", Date.now() - 60_000]] : []);
  const ctx = {
    url: () => base,
    config: {},
    secrets: { has: () => true, get: () => "k" },
    store: { get: (k: string) => store.get(k), set: (k: string, v: unknown) => store.set(k, v) },
  } as unknown as Ctx;
  const log: string[] = [];
  const r = await streamProbe(ctx, (m) => log.push(m), FAST);
  return { r, log, scans: s.scans };
}

describe("streaming probe when the search finds no title", () => {
  it("has the libraries scanned when the catalog has the title and Jellyfin's search does not, and then plays", async () => {
    // a server's stream libraries are added without a scan: Gelato skips every search until there is one
    const { r, scans, log } = await noTitle({ scanHelps: true });
    expect(scans).toBe(1);
    expect(log.join("\n")).toMatch(/the stream library is not scanned yet \(library scan started\)/);
    expect(r).toMatchObject({ ok: true, found: true });
  });

  it("says so when the search still finds nothing, and starts no second scan while one runs", async () => {
    const started = await noTitle({});
    expect(started.scans).toBe(1);
    expect(started.r.ok).toBe(false);
    expect(started.r.found).toBeFalsy();
    expect(started.r.detail).toMatch(
      /has not scanned the stream library yet\. Loge has started a library scan: try again/,
    );
    const running = await noTitle({ running: true, known: true });
    expect(running.scans).toBe(0);
    expect(running.r.detail).toMatch(/Jellyfin is scanning its libraries/);
  });

  it("does not scan again within hours, and then names the library or Jellyfin's log", async () => {
    const unknown = await noTitle({ recent: true });
    expect(unknown.scans).toBe(0);
    expect(unknown.r.detail).toMatch(/No library in Jellyfin has \/config\/gelato\/movies/);
    const known = await noTitle({ recent: true, known: true });
    expect(known.r.detail).toMatch(/Gelato's lines in Jellyfin's log say why/);
  });

  it("names an unreachable or empty catalog, where a scan would not help", async () => {
    const down = await noTitle({ manifest: 502 });
    expect(down.r.detail).toMatch(/catalog cannot be reached \(AIOStreams at 127\.0\.0\.1:\d+: HTTP 502\)/);
    // the manifest's path is the AIOStreams login
    expect(down.r.detail).not.toContain("s3cr3t");
    expect(down.r.detail).not.toMatch(/Sources/);
    expect(down.scans).toBe(0);
    const failing = await noTitle({ manifest: 502, searchFails: true });
    expect(failing.r.detail).toMatch(
      /^Jellyfin's search failed \(GET \/Items → 500.*\): Gelato's catalog cannot be reached/,
    );
    const empty = await noTitle({ metas: 0 });
    expect(empty.r.detail).toMatch(/answers, but finds none of the test titles/);
    expect(empty.scans).toBe(0);
  });
});
