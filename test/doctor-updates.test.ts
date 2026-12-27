// What `loge doctor` says about updates (#35) and the server's clock (#63), from what is on disk only.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { versions } from "../src/catalog.ts";
import type { Docker } from "../src/docker.ts";
import { doctor } from "../src/doctor.ts";
import { type CheckResult, checkReleases, lastCheck } from "../src/releases.ts";
import { Store } from "../src/secrets.ts";
import { type Plan, writePlan } from "../src/update.ts";

const NOW = Date.parse("2026-11-14T12:00:00Z");
const HOUR = 3_600_000;
const earlier = (ms: number) => new Date(NOW - ms).toISOString();
const down = { apiVersion: () => Promise.reject(new Error("down")) } as unknown as Docker;
const tmp = () => mkdtempSync(join(tmpdir(), "loge-doctor-updates-"));

const look = async (dir: string, name: string) =>
  (await doctor(dir, { docker: down, now: NOW })).find((c) => c.name === name);
const withCheck = async (c: Partial<CheckResult>, name: string) => {
  const dir = tmp();
  new Store(dir).set("update.check", { at: earlier(3 * HOUR), ...c });
  return look(dir, name);
};
const withPlan = async (over: Partial<Plan>) => {
  const dir = tmp();
  writePlan(dir, {
    kind: "update",
    from: versions.loge,
    to: "99.0.0",
    fromImage: "a",
    toImage: "b",
    container: "loge",
    backup: "x",
    status: "done",
    log: [],
    at: earlier(3 * HOUR),
    ...over,
  });
  return look(dir, "Last update");
};

describe("the release check in doctor", () => {
  it("is fine when there was none yet, nothing newer, or a newer release", async () => {
    expect(await look(tmp(), "Release check")).toMatchObject({ ok: true });
    expect(await withCheck({}, "Release check")).toMatchObject({
      ok: true,
      detail: "no newer release (checked 3 h ago)",
    });
    const latest = (version: string) => ({ version, image: "x", changes: [] });
    expect((await withCheck({ latest: latest("99.0.0") }, "Release check"))?.detail).toMatch(/^Loge 99\.0\.0 is out/);
    // found before that release was installed
    expect((await withCheck({ latest: latest(versions.loge) }, "Release check"))?.detail).toMatch(/^no newer/);
  });

  it("fails with the stored error, and when none has run for days", async () => {
    const error = "ghcr.io answered 401 for the tags of a/loge (a private image?)";
    const bad = await withCheck({ error }, "Release check");
    expect(bad?.ok).toBe(false);
    expect(bad?.detail).toContain(error);
    const stale = await withCheck({ at: earlier(96 * HOUR) }, "Release check");
    expect(stale?.ok).toBe(false);
    expect(stale?.detail).toContain("is the panel running?");
  });
});

describe("the last update in doctor", () => {
  it("tells one that is done, failed, under way or stuck", async () => {
    expect((await look(tmp(), "Last update"))?.ok).toBe(true);
    const done = await withPlan({ done: earlier(72 * HOUR) });
    expect(done).toMatchObject({ ok: true, detail: `update from Loge ${versions.loge} to 99.0.0 done 3 days ago` });
    const failed = await withPlan({ status: "failed", detail: "no answer within 180 s" });
    expect(failed?.ok).toBe(false);
    expect(failed?.detail).toContain("failed 3 h ago: no answer within 180 s");
    expect((await withPlan({ status: "swapping", at: earlier(5 * 60_000) }))?.ok).toBe(true);
    const stuck = await withPlan({ status: "swapping", at: earlier(45 * 60_000) });
    expect(stuck?.ok).toBe(false);
    expect(stuck?.detail).toContain("started 45 min ago");
  });

  it("does not hold a failure against a release that was installed since", async () => {
    expect((await withPlan({ status: "failed", from: "0.0.1", to: "0.0.2" }))?.ok).toBe(true);
    expect((await withPlan({ status: "failed", from: "0.0.1", to: versions.loge }))?.ok).toBe(true);
    expect((await withPlan({ status: "failed", from: "0.0.1", to: versions.loge, swapped: true }))?.ok).toBe(false);
  });

  it("names a plan or history that cannot be read, and leaves it where it is", async () => {
    for (const name of ["plan.json", "history.json"]) {
      const dir = tmp();
      mkdirSync(join(dir, "update"));
      writeFileSync(join(dir, "update", name), "{ half");
      const c = await look(dir, "Update files");
      expect(c?.ok).toBe(false);
      expect(c?.detail).toContain(join("update", name));
      expect(readdirSync(join(dir, "update"))).toEqual([name]);
      expect(readFileSync(join(dir, "update", name), "utf8")).toBe("{ half");
    }
  });
});

describe("the server's clock in doctor", () => {
  const MIN = 60_000;
  it("is fine below two minutes, wrong beyond, and open without a comparison", async () => {
    expect(await look(tmp(), "Clock")).toMatchObject({ ok: true });
    expect(await withCheck({}, "Clock")).toMatchObject({ ok: true });
    expect((await withCheck({ clockOffsetMs: -90_000 }, "Clock"))?.ok).toBe(true);
    const behind = await withCheck({ clockOffsetMs: 9 * MIN }, "Clock");
    expect(behind?.ok).toBe(false);
    expect(behind?.detail).toMatch(/^this server's clock was 9 min behind \(checked 3 h ago/);
    expect((await withCheck({ clockOffsetMs: -9 * MIN }, "Clock"))?.detail).toContain("9 min ahead");
  });

  it("is suspected when a certificate seems not to be valid now", async () => {
    const c = await withCheck({ error: "fetch failed (certificate is not yet valid)" }, "Clock");
    expect(c?.ok).toBe(false);
    expect(c?.detail).toContain("2026-11-14 12:00 UTC");
  });
});

describe("what the last check found", () => {
  const found = (version: string) => {
    const store = new Store(tmp());
    const latest = { version, image: `registry.example/loge:${version}`, changes: [] };
    store.set("update.check", { at: "2026-11-14T12:00:00.000Z", repo: "registry.example/loge", latest });
    return lastCheck(store);
  };
  it("is offered until it runs: after the update the same release is none to offer, before the next check too", () => {
    expect(found("999.0.0")?.latest?.version).toBe("999.0.0");
    expect(found(versions.loge)).toMatchObject({ repo: "registry.example/loge", latest: undefined });
    expect(found("0.0.1")?.latest).toBeUndefined();
  });
});

describe("the release check compares the clocks", () => {
  // checkReleases asks for Loge's own container only inside one
  const check = async (headers: () => Record<string, string>, status = 200) => {
    const srv = createServer((_req, res) => {
      res.sendDate = false;
      res.writeHead(status, headers()).end(JSON.stringify({ tags: [] }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const registry = `127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const docker = {
      call: async () => ({ RegistryConfig: { IndexConfigs: { [registry]: { Secure: false } } } }),
    } as unknown as Docker;
    const was = process.env.LOGE_IMAGE;
    process.env.LOGE_IMAGE = `${registry}/a/loge:0.1.0`;
    try {
      const store = new Store(tmp());
      await checkReleases(docker, "/nowhere", store);
      return lastCheck(store);
    } finally {
      if (was === undefined) delete process.env.LOGE_IMAGE;
      else process.env.LOGE_IMAGE = was;
      srv.close();
    }
  };
  const ahead = () => ({ Date: new Date(Date.now() + 600_000).toUTCString() });

  // inside a container the check would ask Docker for its own one first
  it.skipIf(existsSync("/.dockerenv"))("by the date in the registry's first answer, also when it refuses", async () => {
    for (const status of [200, 403]) {
      const r = await check(ahead, status);
      expect(!!r?.error).toBe(status === 403);
      expect(Math.abs((r?.clockOffsetMs ?? 0) - 600_000)).toBeLessThanOrEqual(5000);
    }
    expect(await check(() => ({}))).not.toHaveProperty("clockOffsetMs");
    expect(await check(() => ({ ...ahead(), Age: "600" }))).not.toHaveProperty("clockOffsetMs");
  });
});
