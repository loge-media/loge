// Closing a browser at the end of a browser test file. On a busy machine WebKit once took longer to close than Vitest gives
// a hook (ten seconds), and that failed a run in which every test had passed (2027-01-01). So the end waits a limited
// time and then lets go: the browser goes on closing by itself, and Playwright kills what is left of it when the test
// process ends. Starting a browser and setting a test up still fail as before; only the close at the end is forgiven.

/** What this needs of Playwright's `Browser`, so the unit test can hand it a stand-in. */
export interface Closable {
  close(): Promise<void>;
  browserType(): { name(): string };
}

/** Less than Vitest's ten seconds for a hook, with time left for the rest of an `afterAll`. */
export const CLOSE_WAIT_MS = 7_000;

/** Closes `browser`, or lets go of it after `ms`. Never throws: every test of the file has run by now. */
export async function closeBrowser(browser: Closable | null | undefined, ms = CLOSE_WAIT_MS): Promise<void> {
  if (!browser) return;
  const name = browser.browserType().name();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), ms);
  });
  const closed = browser.close().then(
    () => "closed" as const,
    (e: unknown) => e,
  );
  const result = await Promise.race([closed, late]);
  clearTimeout(timer);
  if (result === "late") {
    console.warn(`${name} did not close within ${ms / 1000} s; leaving it to close by itself`);
  } else if (result !== "closed") {
    console.warn(`${name} failed to close: ${result instanceof Error ? result.message : String(result)}`);
  }
}
