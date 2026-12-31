// The Mac's window quits while Loge still starts (scripts/desktop/files/macos/Loge.m): it writes a line to the launcher,
// which ends the Loge it has started instead of waiting until that one is up. A line and not a signal, for a signal would
// end a launcher that has just begun to check a new version, and that would count as a version that does not work.
import type { Readable, Writable } from "node:stream";
import { ended, files, type Journal, read } from "./update/journal.ts";

export const CALL_OFF = "quit\n";

/** An update is under way, or a new version has yet to prove itself. */
export const updating = (dataDir: string) => !ended(read<Journal>(files(dataDir).journal));

/**
 * A window that is gone reads nothing any more, and Node ends a program whose words nobody takes (EPIPE): with it the check
 * of a new version, which goes on without the window. The updater would take that for a version that does not work.
 */
export function outlive(...outputs: Writable[]): void {
  for (const o of outputs) o.on("error", () => {});
}

/** `stop` once, when the line comes; the end of the input alone means nothing, for most launchers have none. */
export function onCallOff(input: Readable, o: { updating: () => boolean; stop: () => void }): void {
  let said = "";
  let done = false;
  input.setEncoding("utf8");
  input.on("error", () => {});
  input.on("data", (d: string) => {
    said = (said + d).slice(-CALL_OFF.length);
    // an update, or the first start after one, comes to its end
    if (done || said !== CALL_OFF || o.updating()) return;
    done = true;
    o.stop();
  });
}
