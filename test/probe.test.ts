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

async function probe(sources: Source[], limits = { stallMs: 150, sourceMs: 1000, totalMs: 5000 }) {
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
    const { r, asked } = await probe(Array(20).fill(stall), { stallMs: 200, sourceMs: 1000, totalMs: 500 });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("stopped after");
    expect(asked.length).toBeLessThan(5);
    expect(Date.now() - t0).toBeLessThan(3000);
  });
});
