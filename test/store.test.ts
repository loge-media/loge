import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Store } from "../src/secrets.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "loge-store-"));

describe("Store (#31)", () => {
  it("round-trips secrets and state, 0600, without leftover temp files", () => {
    const dir = tmp();
    const store = new Store(dir);
    const made = store.secret("panel.secret");
    expect(made).toMatch(/^[0-9a-f]{32}$/);
    expect(new Store(dir).secret("panel.secret")).toBe(made);
    store.setSecret("radarr.apikey", "k1");
    store.setSecret("radarr.apikey", "k2");
    expect(store.secret("radarr.apikey")).toBe("k2");
    store.set("panel.setupDone", true);
    store.set("other", { a: 1 });
    store.set("other", undefined);
    expect(new Store(dir).get("panel.setupDone")).toBe(true);
    expect(store.get("other")).toBeUndefined();
    for (const p of [join(dir, "state.json"), join(dir, "secrets", "radarr.apikey")])
      expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, "secrets")).sort()).toEqual(["panel.secret", "radarr.apikey"]);
    expect(readdirSync(dir).sort()).toEqual(["secrets", "state.json", "state.json.lock", "state.json.lock.next"]);
  });

  it("writes over a temp file a crash left behind", () => {
    const dir = tmp();
    const store = new Store(dir);
    writeFileSync(join(dir, "secrets", "x.tmp"), "half");
    writeFileSync(join(dir, "state.json.tmp"), "{");
    store.setSecret("x", "whole");
    store.set("k", 1);
    expect(readFileSync(join(dir, "secrets", "x"), "utf8")).toBe("whole\n");
    expect(store.get("k")).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(["secrets", "state.json", "state.json.lock", "state.json.lock.next"]);
  });

  it("refuses an empty secret file instead of making a new value", () => {
    const dir = tmp();
    const store = new Store(dir);
    const p = join(dir, "secrets", "sonarr.apikey");
    writeFileSync(p, "  \n");
    const make = vi.fn(() => "new");
    expect(() => store.secret("sonarr.apikey", make)).toThrow(`${p} is empty`);
    expect(() => store.secret("sonarr.apikey", make)).toThrow(
      /loge import.*delete it so the next Apply makes a new one/,
    );
    expect(() => new Store(dir, { readOnly: true }).secret("sonarr.apikey", make)).toThrow(`${p} is empty`);
    expect(make).not.toHaveBeenCalled();
    expect(readFileSync(p, "utf8")).toBe("  \n");
  });

  it("names a state.json that does not parse, with its size and the way out, without quoting it", () => {
    const dir = tmp();
    const store = new Store(dir);
    const text = '{"svc":{"password":"topsecretvalue"';
    writeFileSync(join(dir, "state.json"), text);
    let err: Error | undefined;
    try {
      store.get("panel.setupDone");
    } catch (e) {
      err = e as Error;
    }
    expect(err?.message).toContain(`${join(dir, "state.json")} cannot be read as JSON (${text.length} bytes)`);
    expect(err?.message).toContain("loge import");
    expect(err?.message).not.toContain("topsecretvalue");
    // nothing is set aside or overwritten
    expect(() => store.set("k", 1)).toThrow("cannot be read as JSON");
    expect(readFileSync(join(dir, "state.json"), "utf8")).toBe(text);

    writeFileSync(join(dir, "state.json"), "");
    expect(() => store.get("k")).toThrow("(0 bytes)");
  });
});
