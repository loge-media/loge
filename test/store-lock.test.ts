import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Store } from "../src/secrets.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "loge-store-lock-"));
const SECRETS = new URL("../src/secrets.ts", import.meta.url).href;

/** A separate process, like `loge apply` next to the panel, that sets its own keys `times` times. */
function writer(dir: string, name: string, times: number): Promise<{ code: number | null; err: string }> {
  const script = `
    const { Store } = await import(${JSON.stringify(SECRETS)});
    const store = new Store(${JSON.stringify(dir)});
    for (let i = 0; i < ${times}; i++) store.set(${JSON.stringify(name)} + "." + i, i);
  `;
  return new Promise((done) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (b: Buffer) => {
      err += b.toString();
    });
    child.on("close", (code) => done({ code, err }));
  });
}

describe("state.json written by two processes at once (#10)", () => {
  it("keeps every key both processes set, and neither one fails", async () => {
    const dir = tmp();
    const results = await Promise.all([writer(dir, "a", 200), writer(dir, "b", 200)]);
    expect(results.map((r) => r.err)).toEqual(["", ""]);
    expect(results.map((r) => r.code)).toEqual([0, 0]);
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as Record<string, number>;
    expect(Object.keys(state)).toHaveLength(400);
    expect(readdirSync(dir).sort()).toEqual(["secrets", "state.json"]);
  }, 60_000);

  it("takes over a lock left by a process that was killed while it held it", () => {
    const dir = tmp();
    const store = new Store(dir);
    const lock = join(dir, "state.json.lock");
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    store.set("k", 1);
    expect(store.get("k")).toBe(1);
    expect(existsSync(lock)).toBe(false);
  });

  it("gives up with a clear message when a live process holds the lock too long", () => {
    const dir = tmp();
    const store = new Store(dir, { lockWaitMs: 50 });
    writeFileSync(join(dir, "state.json.lock"), "");
    expect(() => store.set("k", 1)).toThrow(/state\.json\.lock.*another Loge process/);
    expect(store.get("k")).toBeUndefined();
  });

  it("removes a temp file a crashed write left behind, but not one being written right now", () => {
    const dir = tmp();
    const store = new Store(dir);
    const left = join(dir, "state.json.99.abcd.tmp");
    const fresh = join(dir, "state.json.98.efgh.tmp");
    writeFileSync(left, "{");
    writeFileSync(fresh, "{");
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(left, old, old);
    store.set("k", 1);
    expect(existsSync(left)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });
});
