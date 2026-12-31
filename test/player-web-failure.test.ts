// When the player asks again by itself for what could not be loaded (player/src/lib/use-failure.ts).
import { expect, it } from "vitest";
import { ApiError } from "../player/src/lib/api.ts";
import { askAgainMs, mayPass } from "../player/src/lib/errors.ts";

it("asks soon at first, then once a minute at most", () => {
  const waits = Array.from({ length: 30 }, (_, i) => askAgainMs(i));
  expect(waits.slice(0, 5)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000]);
  expect(new Set(waits.slice(5))).toEqual(new Set([60_000]));
});

it("asks again only where the answer can change", () => {
  expect(mayPass(new ApiError(0, "network"))).toBe(true);
  expect(mayPass(new ApiError(502, "upstream-error"))).toBe(true);
  expect(mayPass(new ApiError(200, "bad-response"))).toBe(true);
  expect(mayPass(new ApiError(404, "not-found"))).toBe(false);
  expect(mayPass(new ApiError(429, "rate-limited"))).toBe(false);
});
