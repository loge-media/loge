import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { versions } from "../src/catalog.ts";
import type { Docker } from "../src/docker.ts";
import { healthy, oneShot } from "../src/healthcheck.ts";
import { createApp } from "../src/panel/server.ts";

describe("health check (#33)", () => {
  it("answers GET /api/health without a session, a cookie, Docker or a readable state.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-health-"));
    const docker = new Proxy({}, { get: () => vi.fn(async () => undefined) }) as unknown as Docker;
    const { app } = await createApp(dir, docker);
    writeFileSync(join(dir, "state.json"), "{"); // broken after start: health does not read it
    const r = await app.request("/api/health", { headers: { Host: "panel.test" } });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, version: versions.loge });
    expect(r.headers.getSetCookie()).toEqual([]);
  });

  it("passes for the one-shot commands of the image and asks the panel otherwise", async () => {
    const line = (...a: string[]) =>
      ["node", "--disable-warning=ExperimentalWarning", "/app/src/main.ts", ...a, ""].join("\0");
    expect(oneShot(line())).toBe(false);
    expect(oneShot(line("serve"))).toBe(false);
    for (const cmd of ["apply", "doctor", "swap", "export", "job"]) expect(oneShot(line(cmd))).toBe(true);
    expect(oneShot(line("--data", "/data", "apply"))).toBe(true);
    expect(oneShot(`/sbin/docker-init\0--\0${line("apply")}`)).toBe(true);
    expect(oneShot("")).toBe(false);
    expect(oneShot("sh\0-c\0apply\0")).toBe(false);

    const answer = (status: number) => vi.fn(async () => new Response("{}", { status })) as unknown as typeof fetch;
    const ok = answer(200);
    expect(await healthy(8080, ok)).toBe(true);
    expect(vi.mocked(ok).mock.calls[0]?.[0]).toBe("http://127.0.0.1:8080/api/health");
    expect(await healthy(8080, answer(503))).toBe(false);
    expect(await healthy(8080, (async () => Promise.reject(new Error("ECONNREFUSED"))) as typeof fetch)).toBe(false);
  });
});
