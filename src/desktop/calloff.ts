// The Mac's window quits while Loge still starts (scripts/desktop/files/macos/Loge.m): it writes a line to the launcher,
// which ends the Loge it has started instead of waiting until that one is up. A line and not a signal, for a signal would
// end a launcher that has just begun to check a new version, and that would count as a version that does not work.
import type { Readable } from "node:stream";

export const CALL_OFF = "quit\n";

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
