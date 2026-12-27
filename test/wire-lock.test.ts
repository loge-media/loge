// The wiring stops at the step after its run lock was taken over, and hands on what it did so far.
import { expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import type { Ctx } from "../src/ctx.ts";
import { LockLostError } from "../src/lock.ts";
import { steps } from "../src/plugins/index.ts";
import { wire } from "../src/wire/index.ts";

it("stops before the next step once the lock is gone, keeping the steps before it", async () => {
  const config = parseConfig({ version: 1, storage: { media: "/srv/media", downloads: "/srv/media/dl" } });
  const all = steps(config);
  expect(all.length).toBeGreaterThan(3);
  let checks = 0;
  const ctx = {
    config,
    store: { get: () => undefined },
    log: () => {},
    lockCheck: () => {
      if (++checks === 3) throw new LockLostError(undefined);
    },
  } as unknown as Ctx;
  // every service is there but none healthy: each step is skipped without talking to anything
  const present = new Set(all.flatMap((s) => s.needs));
  const err = await wire(ctx, present, new Set()).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(LockLostError);
  expect((err as LockLostError).done.map((r) => `${r.service}/${r.step}`)).toEqual(
    all.slice(0, 2).map((s) => `${s.service}/${s.step}`),
  );
  expect(checks).toBe(3);
});
