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

type Wait = Parameters<Supervisor["ready"]>[2];
/** A desktop whose services run already; `ready` decides how each wait for a service ends, `n` counting Jellyfin's. */
function desktop(ready: (id: string, n: number, wait: Wait) => Promise<void>, failed: () => string[] = () => []) {
  const d = dirs({ LOGE_DESKTOP_DATA: mkdtempSync(join(tmpdir(), "loge-desktop-wait-")) });
  ensureConfig(d.data);
  let jellyfin = 0;
  const restarted: string[] = [];
  const supervisor = {
    outdated: () => false,
    pid: () => 1,
    // the wiring after the waits finds nothing to talk to, and says so in its steps
    status: (id: string) => ({ state: failed().includes(id) ? "failed" : "starting", since: 0 }),
    restart: async (id: string) => {
      restarted.push(id);
    },
    ready: (id: string, _ms?: number, wait?: Wait) => ready(id, id === "jellyfin" ? ++jellyfin : 0, wait),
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
  return { claim: () => host.claim(config), run, lines, restarted, done: () => done };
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
  // one row for the one cause, with what it held up
  expect(health(r)).toEqual([
    expect.stringMatching(
      /^jellyfin failed: jellyfin did not answer within 120 s; its log: jellyfin\.log; \d+ steps that need it were skipped$/,
    ),
    "aiostreams ok",
    "player ok",
  ]);
  expect(r.results.filter((x) => x.status === "failed" && x.service === "jellyfin")).toHaveLength(1);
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

it("gives a Jellyfin that says it is still starting ten minutes, and says so (#84)", async () => {
  const d = desktop(async (id, n, wait) => {
    // a step that failed later asks once more, and not for ten minutes again
    if (id !== "jellyfin" || n > 1) return expect(wait).toBe(id === "jellyfin" ? undefined : wait);
    expect(wait?.patientMs).toBe(10 * 60_000);
    wait?.busy?.();
  });
  const r = await d.run();
  expect(health(r)).toEqual(["jellyfin ok", "aiostreams ok", "player ok"]);
  expect(d.lines).toContain("jellyfin says it is still starting; waiting for it up to 10 minutes");
});

it("goes on at the next Apply once a Jellyfin that was given up has come up (#84)", async () => {
  const wizard = later<unknown>();
  let asked = 0;
  account.wizard = () => {
    asked++;
    return wizard.promise;
  };
  const up = later<void>();
  // the account's wait lasts until Jellyfin is up; the first Apply's ends before that
  const d = desktop((id, n) =>
    id !== "jellyfin" ? Promise.resolve() : n === 2 ? Promise.reject(new Error("did not answer")) : up.promise,
  );
  const claimed = d.claim();
  expect(health(await d.run())).toEqual([
    expect.stringMatching(/^jellyfin failed: did not answer; \d+ steps/),
    "aiostreams ok",
    "player ok",
  ]);
  expect(asked).toBe(0);
  up.resolve();
  const again = d.run();
  await vi.waitFor(() => expect(asked).toBe(1));
  wizard.resolve({ status: "ok" });
  await claimed;
  expect(health(await again)).toEqual(["jellyfin ok", "aiostreams ok", "player ok"]);
});

it("does not wait for the account without end when Jellyfin's API does not follow (#84)", async () => {
  account.wizard = () => new Promise(() => {});
  const d = desktop(() => Promise.resolve());
  void d.claim();
  vi.useFakeTimers();
  try {
    const run = d.run();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(d.done()).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    const r = await run;
    expect(health(r)[0]).toMatch(
      /^jellyfin failed: jellyfin answers, but its account is still not created; .* Its log: /,
    );
    // nothing else touches Jellyfin while that attempt is still under way
    expect(r.results.filter((x) => x.service === "jellyfin" && x.step !== "health").map((x) => x.status)).not.toContain(
      "failed",
    );
  } finally {
    vi.useRealTimers();
  }
});

it("starts a Jellyfin anew whose start had failed, and no other service (#84)", async () => {
  account.wizard = async () => ({ status: "ok" });
  let failed = ["jellyfin"];
  const d = desktop(
    async () => {},
    () => failed,
  );
  const r = await d.run();
  expect(d.restarted).toEqual(["jellyfin"]);
  expect(r.results[0]).toMatchObject({ service: "jellyfin", step: "process", status: "done" });
  expect(health(r)).toEqual(["jellyfin ok", "aiostreams ok", "player ok"]);
  failed = [];
  await d.run();
  expect(d.restarted).toEqual(["jellyfin"]);
});
