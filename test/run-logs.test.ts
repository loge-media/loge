// The logs people read and pass on: the services' through the panel, and the kept ones of the last runs.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Docker } from "../src/docker.ts";
import type { NativeHost } from "../src/native.ts";
import { buildApi } from "../src/panel/api.ts";
import type { PanelAuth } from "../src/panel/auth.ts";
import { type RunLogFile, startRunLog } from "../src/panel/runLogs.ts";
import { Runner, type RunSummary, recoverInterruptedRun } from "../src/panel/runner.ts";
import { Store } from "../src/secrets.ts";

const KEY = "0f1e2d3c-known-key";
const setup = (docker: Partial<Docker> = {}, more: { native?: NativeHost; signedIn?: boolean } = {}) => {
  const dataDir = mkdtempSync(join(tmpdir(), "loge-run-logs-"));
  const store = new Store(dataDir);
  store.setSecret("radarr.apikey", KEY);
  const runner = new Runner(store);
  const auth = {
    apiUser: async () => (more.signedIn === false ? undefined : "admin"),
    hasAdmin: () => true,
  } as unknown as PanelAuth;
  const api = buildApi({
    dataDir,
    store,
    docker: docker as Docker,
    auth,
    clientIp: async () => "x",
    runner,
    native: more.native,
  });
  return { dataDir, store, runner, api, logs: join(dataDir, "logs") };
};
type Job = Parameters<Runner["start"]>[1];
const ok = { seconds: 1, failed: 0, changed: 0, results: [] };
const finish = (r: Runner, kind: string, job: Job) =>
  new Promise<RunSummary | null>((resolve) => {
    r.start(kind, job);
    r.subscribe((e) => e.event === "done" && resolve(e.data));
  });
afterEach(() => vi.restoreAllMocks());

describe("a service's log in the panel (#18)", () => {
  const raw = [
    `first line ${KEY.slice(0, 9)}`,
    `${KEY.slice(9)} the key, wrapped`,
    `GET http://prowlarr:9696/1/api?t=search&apikey=unknown-one&q=example 200`,
    `{"user": "example", "password": "unknown two", "tries": 1}`,
    "nothing in here",
  ];
  const docker = (seen: number[] = []) =>
    ({
      listContainers: async () => [{ Id: "c1", Labels: { "loge.service": "radarr" } }],
      logs: async (_id: string, tail: number) => {
        seen.push(tail);
        return `${raw.slice(-tail).join("\n")}\n`;
      },
    }) as unknown as Docker;

  it("has no key or password in it; the rest of a line stays", async () => {
    const res = await setup(docker()).api.request("/services/radarr/logs");
    expect(((await res.json()) as { logs: string }).logs.split("\n")).toEqual([
      "first line *** the key, wrapped",
      "GET http://prowlarr:9696/1/api?t=search&apikey=***&q=example 200",
      '{"user": "example", "password": "***", "tries": 1}',
      "nothing in here",
    ]);
  });

  it("reads beyond the first line shown, so no half of a wrapped key is left", async () => {
    const seen: number[] = [];
    const many = Array.from({ length: 9 }, (_, i) => `line ${i}`);
    raw.push(...many.slice(0, 6));
    const res = await setup(docker(seen)).api.request("/services/radarr/logs?tail=10");
    raw.splice(-6);
    expect(seen[0]).toBeGreaterThan(10);
    const { logs } = (await res.json()) as { logs: string };
    expect(logs.split("\n").length).toBeLessThanOrEqual(10);
    expect(logs).not.toContain(KEY.slice(9));
  });

  it("is cleaned in Loge Desktop too", async () => {
    const native = { list: () => [{ id: "jellyfin" }], logs: () => raw.join("\n") } as unknown as NativeHost;
    const res = await setup({}, { native }).api.request("/services/jellyfin/logs");
    const text = await res.text();
    for (const x of [KEY, KEY.slice(9), "unknown-one", "unknown two"]) expect(text).not.toContain(x);
  });
});

describe("the logs of the last runs (#12)", () => {
  it("keeps a run's lines and failures without secrets, on disk, on the page and in the download", async () => {
    const { dataDir, runner, api, store, logs } = setup();
    const lines: string[] = [];
    const job: Job = async (log) => {
      runner.subscribe((e) => e.event === "log" && lines.push(e.data));
      log(`asking http://radarr:7878/api?apikey=unknown-one with ${KEY}`);
      store.setSecret("new.key", "made-in-this-run");
      log("now made-in-this-run");
      const detail = "refused https://files.example.org/d/AB12/Film.mkv";
      return { ...ok, failed: 1, results: [{ service: "radarr", step: "root folder", status: "failed", detail }] };
    };
    const summary = await finish(runner, "apply", job);
    const name = summary?.log ?? "";
    expect(name).toMatch(/^\d{4}-\d\d-\d\dT[\d-]+Z-apply\.log$/);
    const text = readFileSync(join(logs, name), "utf8");
    expect(text).toMatch(
      /apply started\n.*asking http:\/\/radarr:7878\/api\?apikey=\*\*\* with \*\*\*\n.*now \*\*\*\n/,
    );
    expect(text).toContain("FAILED: radarr / root folder: refused https://files.example.org/***");
    expect(`${lines.join("\n")}\n`).toBe(text);
    expect(statSync(logs).mode & 0o777).toBe(0o700);
    expect(statSync(join(logs, name)).mode & 0o777).toBe(0o600);
    expect(store.get<RunSummary>("panel.lastRun")?.log).toBe(name);

    const list = (await (await api.request("/run/logs")).json()) as RunLogFile[];
    expect(list).toEqual([{ name, kind: "apply", at: expect.stringMatching(/Z$/), size: text.length }]);
    expect(Number.isNaN(Date.parse(list[0]?.at ?? ""))).toBe(false);
    // what became known only later is taken out on the way
    writeFileSync(join(dataDir, "logs", name), `${text}later-known\n`);
    store.setSecret("later.key", "later-known");
    const file = await api.request(`/run/logs/${name}`);
    expect(file.headers.get("content-disposition")).toBe(`attachment; filename="loge-${name}"`);
    expect(await file.text()).toBe(`${text}***\n`);
  });

  it("keeps the newest ten and leaves other files alone", () => {
    const { dataDir, logs } = setup();
    mkdirSync(logs);
    writeFileSync(join(logs, "loge.log"), "Loge Desktop's own");
    for (let i = 10; i < 22; i++) startRunLog(dataDir, "test", `2026-01-${i}T00:00:00.000Z`)?.close();
    const left = readdirSync(logs).sort();
    expect(left).toHaveLength(11);
    expect(left[0]).toBe("2026-01-12T00-00-00-000Z-test.log");
    expect(left).toContain("loge.log");
  });

  it("stops at a size", () => {
    const { dataDir, logs } = setup();
    const w = startRunLog(dataDir, "apply", "2026-01-10T00:00:00.000Z");
    for (let i = 0; i < 30; i++) w?.write("x".repeat(100_000));
    expect(statSync(join(logs, w?.name ?? "")).size).toBeLessThan(1_200_000);
  });

  it("a run cut off by a restart still names its log", () => {
    const { runner, store } = setup();
    runner.start("apply", () => new Promise(() => {}));
    expect(recoverInterruptedRun(store)).toBe(true);
    expect(store.get<RunSummary>("panel.lastRun")?.log).toMatch(/-apply\.log$/);
  });

  it("a folder that takes no file does not stop the run", async () => {
    const { dataDir, runner } = setup();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    writeFileSync(join(dataDir, "logs"), "a file where the folder should be");
    const summary = await finish(runner, "apply", async () => ok);
    expect(summary).toMatchObject({ failed: 0 });
    expect(summary?.log).toBeUndefined();
    expect(said).toHaveBeenCalledTimes(1);
  });

  it("hands out nothing but these files, and nothing without a session", async () => {
    const { dataDir, api, logs } = setup();
    mkdirSync(logs);
    writeFileSync(join(logs, "loge.log"), "x");
    writeFileSync(join(dataDir, "x-apply.log"), "x");
    for (const n of ["..%2Fstate.json", "%2E%2E%2Fsecrets%2Fradarr.apikey", "loge.log", "..%2Fx-apply.log"])
      expect((await api.request(`/run/logs/${n}`)).status, n).toBe(404);
    const out = setup({}, { signedIn: false }).api;
    for (const p of ["/run/logs", "/run/logs/x", "/services/radarr/logs"])
      expect((await out.request(p)).status, p).toBe(401);
  });
});
