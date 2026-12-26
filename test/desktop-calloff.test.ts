// Quit in the Mac's window while Loge starts: the line its launcher gets (src/desktop/calloff.ts).
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { CALL_OFF, onCallOff } from "../src/desktop/calloff.ts";

function launcher(updating = false) {
  const input = new PassThrough();
  const seen = { updating, stops: 0 };
  onCallOff(input, { updating: () => seen.updating, stop: () => seen.stops++ });
  const say = async (text: string) => {
    input.write(text);
    await new Promise((r) => setTimeout(r, 5));
  };
  return { input, seen, say };
}

it("stops once when the window quits, also when the line comes in pieces (#84)", async () => {
  const { seen, say } = launcher();
  await say("qu");
  expect(seen.stops).toBe(0);
  await say("it\n");
  expect(seen.stops).toBe(1);
  await say(CALL_OFF);
  expect(seen.stops).toBe(1);
});

it("does nothing at the end of the input or for other words (#84)", async () => {
  const { input, seen, say } = launcher();
  await say("start\n");
  input.end();
  await new Promise((r) => setTimeout(r, 5));
  expect(seen.stops).toBe(0);
});

it("lets an update and the first start after one come to their end (#84)", async () => {
  const { seen, say } = launcher(true);
  await say(CALL_OFF);
  expect(seen.stops).toBe(0);
});

it("is the line that the Mac's window writes", () => {
  const window = readFileSync(new URL("../scripts/desktop/files/macos/Loge.m", import.meta.url), "utf8");
  expect(window).toContain(`write(fd, ${JSON.stringify(CALL_OFF)}, ${CALL_OFF.length})`);
});
