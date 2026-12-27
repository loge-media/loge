// Loge Desktop's Apply when another run took its lock over, as after a sleep of the computer (src/desktop/host.ts).
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { ensureConfig } from "../src/desktop/config.ts";
import { createHost, needsWiring } from "../src/desktop/host.ts";
import { dirs } from "../src/desktop/paths.ts";
import type { Supervisor } from "../src/desktop/supervisor.ts";
import { Store } from "../src/secrets.ts";

/** A desktop whose services start at once; `on` hears of each start and of the first wait for a service. */
function desktop(on: (what: string) => void) {
  const d = dirs({ LOGE_DESKTOP_DATA: mkdtempSync(join(tmpdir(), "loge-desktop-lock-")) });
  ensureConfig(d.data);
  const store = new Store(d.data);
  const ports = { panel: 28080, jellyfin: 28096, aiostreams: 28300, player: 28090, playerInternal: 28091 };
  const did: string[] = [];
  const tell = (what: string) => {
    did.push(what);
    on(what);
  };
  const supervisor = {
    outdated: () => false,
    pid: () => undefined,
    status: () => ({ state: "starting", since: 0 }),
    start: async (id: string) => tell(`start ${id}`),
    ready: async (id: string) => {
      tell(`ready ${id}`);
      throw new Error("not up in this test");
    },
  } as unknown as Supervisor;
  const host = createHost({
    dirs: d,
    store,
    ports,
    supervisor,
    quit: () => {},
    redeem: async () => undefined,
    reopen: () => {},
    updates: {} as never,
  });
  const lock = join(d.data, "run.lock");
  const takeOver = () => {
    const mine = JSON.parse(readFileSync(lock, "utf8")) as Record<string, string>;
    writeFileSync(lock, JSON.stringify({ ...mine, owner: "job favourites", token: "another run's" }));
  };
  const run = () => host.run(loadConfig(join(d.data, "loge.yaml")), () => {}, "panel apply");
  return { run, did, lock, takeOver, unwired: () => needsWiring(store, d.data, ports) };
}

const LOST = {
  service: "loge",
  step: "lock",
  status: "failed",
  detail: expect.stringContaining("another run took over the run lock (job favourites on "),
};

it("starts no further service once another run has the lock, and says what it had done", async () => {
  const d = desktop((what) => what === "start jellyfin" && d.takeOver());
  const r = await d.run();
  expect(d.did).toEqual(["start jellyfin"]);
  expect(r.results).toEqual([{ service: "jellyfin", step: "process", status: "done", detail: "started" }, LOST]);
  expect([r.changed, r.failed]).toEqual([1, 1]);
  expect(d.unwired()).toBe(true); // the next start of Loge Desktop wires the services
  // the other run's lock stays
  expect(readFileSync(d.lock, "utf8")).toContain("job favourites");
});

it("does not wait for the services when the last of them started after that", async () => {
  const d = desktop((what) => what === "start player" && d.takeOver());
  const r = await d.run();
  expect(d.did).toEqual(["start jellyfin", "start aiostreams", "start player"]);
  expect(r.results.at(-1)).toEqual(LOST);
});

it("changes no setting of a service when the lock went while it waited for them", async () => {
  const d = desktop((what) => what === "ready player" && d.takeOver());
  const r = await d.run();
  expect(r.results.map((x) => `${x.service}/${x.step}/${x.status}`)).toEqual([
    "jellyfin/process/done",
    "aiostreams/process/done",
    "player/process/done",
    "jellyfin/health/failed",
    "aiostreams/health/failed",
    "player/health/failed",
    "loge/lock/failed",
  ]);
  expect(d.unwired()).toBe(true);
});
