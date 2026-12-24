// Ctrl-C (SIGINT) or `docker stop` (SIGTERM) during a CLI command. Node's default for a signal ends the process without
// its "exit" event, so the run lock (src/lock.ts removes it on "exit") would stay behind for STALE_MS and the panel would
// say "cli apply is running" for a run that is gone. As PID 1 in a container Node even ignores SIGTERM.
import { holdsRunLock } from "./lock.ts";

/** The usual shell codes: 128 + the signal's number. */
export const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 } as const;

/**
 * Exit with 130 or 143 on SIGINT or SIGTERM, after one line on stderr. Synchronous on purpose: process.exit() runs the
 * "exit" listeners, which is all the run lock needs.
 */
export function exitOnSignals(): void {
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => {
      // a helper container an interrupted run left behind goes at the start of a later run (src/helpers.ts): a stopped
      // one after its grace of 2 min, a running one once its own time limit has passed
      const note = holdsRunLock()
        ? ": run lock released; a helper container left behind is removed by the next run"
        : "";
      process.stderr.write(`interrupted${note}\n`);
      process.exit(SIGNAL_EXIT[sig]);
    });
}
