import { afterEach, expect, it, vi } from "vitest";
import { CLOSE_WAIT_MS, type Closable, closeBrowser } from "./close-browser.ts";

const browser = (close: () => Promise<void>): Closable & { close: ReturnType<typeof vi.fn> } => ({
  close: vi.fn(close),
  browserType: () => ({ name: () => "webkit" }),
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("waits for a browser that closes in time, without a word", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const b = browser(() => new Promise((r) => setTimeout(r, 5)));
  await closeBrowser(b, 1_000);
  expect(b.close).toHaveBeenCalledOnce();
  expect(warn).not.toHaveBeenCalled();
});

it("lets go of a browser that takes longer than the wait, and says so", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let done = false;
  const ending = closeBrowser(
    browser(() => new Promise(() => {})),
    7_000,
  ).then(() => {
    done = true;
  });
  await vi.advanceTimersByTimeAsync(6_999);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await ending;
  expect(warn).toHaveBeenCalledWith("webkit did not close within 7 s; leaving it to close by itself");
});

it("does not fail the file when closing throws", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(closeBrowser(browser(() => Promise.reject(new Error("pipe closed"))))).resolves.toBeUndefined();
  expect(warn).toHaveBeenCalledWith("webkit failed to close: pipe closed");
});

it("does nothing without a browser, for an engine this machine cannot start", async () => {
  await expect(closeBrowser(null)).resolves.toBeUndefined();
  await expect(closeBrowser(undefined)).resolves.toBeUndefined();
});

it("waits less than Vitest gives a hook (vitest.e2e.config.ts keeps the default of 10 s)", () => {
  expect(CLOSE_WAIT_MS).toBeLessThan(10_000);
});
