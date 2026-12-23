// The launcher's part of an update (src/desktop/main.ts): starts the one the user agreed to when no Loge runs, picks up one
// that was cut short, and lets a new version prove itself at its first start.
import { spawn } from "node:child_process";
import { constants, copyFileSync, cpSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireInstance, instanceHeld, type Status } from "../control.ts";
import {
  type Approved,
  advance,
  confirm,
  ended,
  files,
  type Journal,
  type Mode,
  openUpdates,
  type Ready,
  read,
  remove,
  type Trial,
  wayBack,
  write,
} from "./journal.ts";
import { installed, workDir } from "./program.ts";
import { type Source, target } from "./release.ts";

/** The bundle this file is part of: the folder with app/ and runtime/. */
export const bundleRoot = () => fileURLToPath(new URL("../../../../", import.meta.url)).replace(/[/\\]$/, "");
/** What this build trusts and asks, or undefined: run from the source. */
export const source = () => read<Source>(fileURLToPath(new URL("../../../update.json", import.meta.url)));

export interface Turn {
  /** the version Loge is about to be */
  version: string;
  /** Windows: the window has to start this itself, for what the launcher starts ends with the window */
  command?: string;
  args?: string[];
}

/** Everything the tool needs, out of the program's folder. */
function layTool(dataDir: string, node: string): string[] {
  const { tool } = files(dataDir);
  remove(tool);
  const app = fileURLToPath(new URL("../../../", import.meta.url));
  mkdirSync(join(tool, "src", "desktop"), { recursive: true, mode: 0o700 });
  for (const f of ["src/desktop/update", "src/desktop/control.ts", "src/fsutil.ts", "update.json"])
    cpSync(join(app, f), join(tool, f), { recursive: true });
  writeFileSync(join(tool, "package.json"), '{ "type": "module" }\n');
  const own = join(tool, basename(node));
  copyFileSync(node, own, constants.COPYFILE_FICLONE);
  return [own, "--disable-warning=ExperimentalWarning", join(tool, "src", "desktop", "update", "tool.ts"), dataDir];
}

function begin(dataDir: string, j: Journal, node: string, window: boolean): Turn {
  const [command = "", ...args] = layTool(dataDir, node);
  write(files(dataDir).journal, j);
  const version = j.kind === "back" || j.phase === "reverting" || j.phase === "swapping" ? j.from : j.to;
  if (window && process.platform === "win32") return { version, command, args };
  spawn(command, args, { cwd: dataDir, detached: true, windowsHide: true, stdio: "ignore" }).unref();
  return { version };
}

export interface Here {
  dataDir: string;
  logs: string;
  version: string;
  mode: Mode;
  node: string;
  root?: string;
}

/** The launcher, and the window it answers to; a terminal it was typed into stays. */
const waitFor = (mode: Mode) => [process.pid, ...(mode === "window" ? [process.ppid] : [])];

/** A tool that was started a moment ago may not have its lock yet: Loge was opened twice. Waits for it. */
function toolComes(dir: string, j: Journal): boolean {
  for (;;) {
    if (instanceHeld(dir)) return true;
    const age = Date.now() - Date.parse(j.since);
    if (!(age >= 0 && age < TOOL_STARTS_MS)) return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}
const TOOL_STARTS_MS = 15_000;

/**
 * Before Loge starts. A turn: the update goes on without this launcher, which must end now. "trial": this is the new
 * version's first start.
 */
export function takeTurn(h: Here): Turn | "trial" | undefined {
  const f = files(h.dataDir);
  let j = read<Journal>(f.journal);
  const agreed = read<Approved>(f.approved);
  if (ended(j) && !agreed) return undefined;
  if (instanceHeld(f.dir)) {
    j = read<Journal>(f.journal);
    if (j?.phase === "swapped") return j.to === h.version ? "trial" : { version: j.to };
    if (j && !ended(j)) return { version: j.kind === "back" || j.phase === "reverting" ? j.from : j.to };
    return undefined; // it is done and about to end
  }
  // it was cut short: the power, a restart of the computer
  if (j && !ended(j)) {
    if (j.phase === "swapped" && j.to === h.version) return "trial";
    // nothing was changed yet, or somebody has installed a version by hand since
    if (j.phase === "preparing" || ![j.from, j.to].includes(h.version)) {
      const mine = toolComes(f.dir, j) ? undefined : acquireInstance(f.dir);
      // the tool has begun meanwhile
      if (!mine) return takeTurn(h);
      advance(h.dataDir, j, "aborted", "it was cut short");
      // not again by itself: whatever cut it short may do so every time, and Loge would never open
      remove(f.approved);
      mine.release();
      return undefined;
    }
    return begin(h.dataDir, { ...j, mode: h.mode, wait: waitFor(h.mode) }, h.node, h.mode === "window");
  }
  if (!agreed || instanceHeld(h.dataDir)) return undefined;
  const next = planned(h, agreed);
  if (typeof next === "string") {
    console.error(`the update is not installed: ${next}`);
    remove(f.approved);
    return undefined;
  }
  return begin(h.dataDir, next, h.node, h.mode === "window");
}

function planned(h: Here, a: Approved): Journal | string {
  const f = files(h.dataDir);
  if (a.from !== h.version) return `it was for ${a.from}, this is ${h.version}`;
  const t = target();
  if (!t) return "there is no package for this system";
  const now = new Date().toISOString();
  const rest = { at: now, since: now, mode: h.mode, wait: waitFor(h.mode), logs: h.logs };
  if (a.kind === "back") {
    const way = read<Journal>(f.way);
    if (!way || wayBack(h.dataDir, h.version)?.version !== a.to) return "there is no way back";
    return { ...way, ...rest, kind: "back", phase: "preparing" };
  }
  const ready = read<Ready>(f.ready);
  if (ready?.version !== a.to) return "the new version is not downloaded";
  const i = installed(h.root ?? bundleRoot(), t, h.dataDir);
  if (i.cannot) return i.cannot;
  const work = workDir(i, f.program);
  const suffix = i.kind === "app" ? ".app" : "";
  return {
    ...rest,
    kind: "update",
    phase: "preparing",
    from: a.from,
    to: a.to,
    target: t,
    program: { kind: i.kind, path: i.path },
    staged: join(work, `staged${suffix}`),
    // named after the version, for the way back from here may still be open and has its own
    previous: join(work, `previous-${a.from}${suffix}`),
    failed: join(work, `failed${suffix}`),
    snapshot: join(f.dir, `before-${a.from}`),
  };
}

// ------------------------------------------------------------------ the new version's first start

/** AIOStreams may load for minutes the first time; that long it only has to be alive. */
const PATIENT_MS = 90_000;

export interface TrialOptions {
  status: () => Promise<Status | undefined>;
  now?: () => number;
  pause?: () => Promise<unknown>;
  limitMs?: number;
}

/** Undefined once panel, Jellyfin and player run and AIOStreams is at least alive; otherwise what is wrong. */
export async function proves(o: TrialOptions): Promise<string | undefined> {
  const now = o.now ?? Date.now;
  const pause = o.pause ?? (() => new Promise((done) => setTimeout(done, 1000)));
  const since = now();
  let failed = 0;
  let away = 0;
  for (; ; await pause()) {
    const s = await o.status();
    // one answer that does not come is a busy computer
    away = s && s.state !== "stopping" ? 0 : away + 1;
    if (away >= 5) return "Loge ended right after its start";
    const state = (id: string) => s?.services[id];
    const down = Object.entries(s?.services ?? {}).find(([, v]) => v === "failed" || v === "stopped");
    failed = down ? failed + 1 : 0;
    if (down && failed >= 5) return `${down[0]} does not run with it`;
    if (s?.state === "running" && state("jellyfin") === "running" && state("player") === "running") {
      if (state("aiostreams") === "running") return undefined;
      if (state("aiostreams") === "starting" && now() - since > PATIENT_MS) return undefined;
    }
    if (now() - since > (o.limitMs ?? 600_000)) return "its services were not ready in time";
  }
}

export interface Record {
  /** tell the tool that this start is under way */
  beat(pid?: number): void;
  /** the result; a turn when the old version comes back and this launcher must end */
  finish(problem: string | undefined): Turn | undefined;
}

/** What the tool is told about this start. It decides, unless it is gone. */
export function record(h: Here & { build: string }): Record {
  const f = openUpdates(h.dataDir);
  let pid: number | undefined;
  const say = (state: Trial["state"], reason?: string) =>
    write(f.trial, {
      version: h.version,
      build: h.build,
      state,
      at: new Date().toISOString(),
      ...(pid ? { pid } : {}),
      wait: waitFor(h.mode),
      ...(reason ? { reason } : {}),
    } satisfies Trial);
  return {
    beat: (p) => {
      pid = p ?? pid;
      say("running");
    },
    finish: (problem) => {
      say(problem ? "failed" : "ok", problem);
      const j = read<Journal>(f.journal);
      if (!j) return undefined;
      if (instanceHeld(f.dir)) return problem ? { version: j.from } : undefined;
      // the tool is gone, with a restart of the computer in between
      if (problem)
        return begin(
          h.dataDir,
          { ...j, phase: "reverting", reason: problem, mode: h.mode, wait: waitFor(h.mode) },
          h.node,
          h.mode === "window",
        );
      const mine = acquireInstance(f.dir);
      if (mine) {
        confirm(h.dataDir, j);
        mine.release();
      }
      return undefined;
    },
  };
}
