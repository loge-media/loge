// The Mac's window quits or goes while Loge starts: the line its launcher gets (src/desktop/calloff.ts).
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { CALL_OFF, onCallOff, updating } from "../src/desktop/calloff.ts";
import { files, openUpdates, type Phase, write } from "../src/desktop/update/journal.ts";

function launcher(busy = false) {
  const input = new PassThrough();
  const seen = { busy, stops: 0 };
  onCallOff(input, { updating: () => seen.busy, stop: () => seen.stops++ });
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

it("knows from the journal whether one is under way (#84)", () => {
  const data = mkdtempSync(join(tmpdir(), "loge-calloff-"));
  expect(updating(join(data, "not there"))).toBe(false);
  openUpdates(data);
  expect(updating(data)).toBe(false);
  const at = (phase: Phase) => {
    write(files(data).journal, { kind: "update", phase, from: "1.0.0", to: "1.1.0" });
    return updating(data);
  };
  expect((["preparing", "swapping", "swapped", "reverting"] as const).map(at)).toEqual([true, true, true, true]);
  expect((["confirmed", "reverted", "aborted"] as const).map(at)).toEqual([false, false, false]);
});

it("is the line that the Mac's window writes", () => {
  const window = readFileSync(new URL("../scripts/desktop/files/macos/Loge.m", import.meta.url), "utf8");
  expect(window).toContain(`write(fd, ${JSON.stringify(CALL_OFF)}, ${CALL_OFF.length})`);
});

it("the check of a new version goes on when the window that reads its lines is gone", async () => {
  const run = async (first: string) => {
    const script = `import { outlive } from ${JSON.stringify(resolve("src/desktop/calloff.ts"))};
      ${first}
      for (let i = 0; i < 5; i++) {
        console.log(JSON.stringify({ progress: i }));
        await new Promise((r) => setTimeout(r, 50));
      }`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    // the window goes after the first line
    child.stdout.once("data", () => child.stdout.destroy());
    return new Promise((done) => child.on("exit", done));
  };
  if (process.platform !== "win32") expect(await run("")).not.toBe(0);
  expect(await run("outlive(process.stdout, process.stderr);")).toBe(0);
});
