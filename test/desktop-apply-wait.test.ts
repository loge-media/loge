// What Loge Desktop's Apply waits for while Jellyfin's account is still being created (claim in src/desktop/host.ts).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { ensureConfig } from "../src/desktop/config.ts";
import { createHost } from "../src/desktop/host.ts";
import { dirs } from "../src/desktop/paths.ts";
import type { Supervisor } from "../src/desktop/supervisor.ts";
import { Store } from "../src/secrets.ts";

const account = vi.hoisted(() => ({ wizard: async (): Promise<unknown> => ({ status: "ok" }) }));
vi.mock("../src/wire/jellyfin.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/wire/jellyfin.ts")>()),
  wizard: () => account.wizard(),
}));

const later = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

/** A desktop whose services run already; `ready` decides how each wait for a service ends, `n` counting Jellyfin's. */
function desktop(ready: (id: string, n: number) => Promise<void>) {
  const d = dirs({ LOGE_DESKTOP_DATA: mkdtempSync(join(tmpdir(), "loge-desktop-wait-")) });
  ensureConfig(d.data);
  let jellyfin = 0;
  const supervisor = {
    outdated: () => false,
    pid: () => 1,
    // the wiring after the waits finds nothing to talk to, and says so in its steps
    status: () => ({ state: "failed", since: 0 }),
    ready: (id: string) => ready(id, id === "jellyfin" ? ++jellyfin : 0),
  } as unknown as Supervisor;
  const host = createHost({
    dirs: d,
    store: new Store(d.data),
    ports: { panel: 28080, jellyfin: 28096, aiostreams: 28300, player: 28090, playerInternal: 28091 },
    supervisor,
    quit: () => {},
    redeem: async () => undefined,
    reopen: () => {},
    updates: {} as never,
  });
  const config = loadConfig(join(d.data, "loge.yaml"));
  const lines: string[] = [];
  let done = false;
  const run = () =>
    host
      .run(config, (l) => lines.push(l), "panel apply")
      .finally(() => {
        done = true;
      });
  return { claim: () => host.claim(config), run, lines, done: () => done };
}

const health = (r: Awaited<ReturnType<ReturnType<typeof desktop>["run"]>>) =>
  r.results.filter((x) => x.step === "health").map((x) => `${x.service} ${x.status}${x.detail ? `: ${x.detail}` : ""}`);

it("gives up on a Jellyfin that does not answer without waiting for the attempts to create its account", async () => {
  const stuck = "jellyfin did not answer within 120 s; its log: jellyfin.log";
  // the account's first wait for Jellyfin is still going on; Apply's own wait for it has ended
  const d = desktop((id, n) =>
    id !== "jellyfin" ? Promise.resolve() : n === 1 ? new Promise(() => {}) : Promise.reject(new Error(stuck)),
  );
  void d.claim().catch(() => {});
  const r = await d.run();
  expect(health(r)).toEqual([`jellyfin failed: ${stuck}`, "aiostreams ok", "player ok"]);
  // it names what it waits for, and what is left
  expect(d.lines.filter((l) => l.includes("waiting for"))).toEqual([
    "waiting for jellyfin, aiostreams, player",
    "jellyfin did not come up; waiting for aiostreams, player",
    "aiostreams answers; waiting for player",
  ]);
});

it("once Jellyfin answers, waits until its account is there before it changes Jellyfin's settings", async () => {
  const wizard = later<unknown>();
  let asked = 0;
  account.wizard = () => {
    asked++;
    return wizard.promise;
  };
  const d = desktop(() => Promise.resolve());
  const claimed = d.claim();
  const running = d.run();
  await vi.waitFor(() => expect(d.lines).toContain("player answers; waiting for jellyfin"));
  await new Promise((r) => setTimeout(r, 50));
  expect(d.done()).toBe(false);
  expect(asked).toBe(1); // only the account's attempt, not a second one from Apply's wiring yet
  wizard.resolve({ status: "ok" });
  await claimed;
  const r = await running;
  expect(health(r)).toEqual(["jellyfin ok", "aiostreams ok", "player ok"]);
});
