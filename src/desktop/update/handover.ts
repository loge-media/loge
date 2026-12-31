// The launcher's part of an update (src/desktop/main.ts): starts the one the user agreed to when no Loge runs, picks up one
// that was cut short, and lets a new version prove itself at its first start.
import { spawn } from "node:child_process";
import { constants, copyFileSync, cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireInstance, type Instance, instanceHeld, type Status } from "../control.ts";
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
  /** that is the version before, with the settings and data from before the update: only for what is said meanwhile */
  back?: true;
  /** Windows: the window has to start this itself, for what the launcher starts ends with the window */
  command?: string;
  args?: string[];
}

const goesBack = (j: Journal): Turn => ({ version: j.from, back: true });

/** The same for a terminal and a notification as the window's page says (scripts/desktop/files/splash.html). */
export const announced = (t: Turn) =>
  t.back
    ? `Loge goes back to ${t.version}, with your settings and data as they were before the update, and starts by itself in a moment`
    : `Loge is being updated to ${t.version} and starts by itself in a moment`;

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
  const hand = join(bundleRoot(), "..", "MacOS", "Loge");
  if (process.platform === "darwin" && existsSync(hand))
    copyFileSync(hand, join(tool, "Loge"), constants.COPYFILE_FICLONE);
  return [own, "--disable-warning=ExperimentalWarning", join(tool, "src", "desktop", "update", "tool.ts"), dataDir];
}

function begin(dataDir: string, j: Journal, node: string, window: boolean): Turn {
  const [command = "", ...args] = layTool(dataDir, node);
  // what an earlier tool left says nothing about this one, also when the clock went back since
  const { left: _, ...earlier } = j;
  write(files(dataDir).journal, { ...earlier, launched: new Date().toISOString() } satisfies Journal);
  const turn = j.kind === "back" || j.phase === "reverting" || j.phase === "swapping" ? goesBack(j) : { version: j.to };
  if (window && process.platform === "win32") return { ...turn, command, args };
  spawn(command, args, { cwd: dataDir, detached: true, windowsHide: true, stdio: "ignore" }).unref();
  return turn;
}

export interface Here {
  dataDir: string;
  logs: string;
  version: string;
  mode: Mode;
  node: string;
  root?: string;
}

/** Kept from the start: once the window is killed, the system names another parent, which never ends. */
const PARENT = process.ppid;
/** The launcher, and the window it answers to; a terminal it was typed into stays. */
const waitFor = (mode: Mode) => [process.pid, ...(mode === "window" ? [PARENT] : [])];

/** A tool that was started a moment ago may not have its lock yet: Loge was opened twice. Waits for it, or for its end. */
export function toolComes(f: ReturnType<typeof files>): boolean {
  for (;;) {
    if (instanceHeld(f.dir)) return true;
    // it can be through already
    const j = read<Journal>(f.journal);
    if (!j || ended(j)) return true;
    const launched = Date.parse(j.launched ?? j.since);
    // the one that was started last has ended already, without a result (#70); a time to come is of a clock that went back
    const left = j.left ? Date.parse(j.left) : Number.NaN;
    if (left >= launched && left <= Date.now()) return false;
    const age = Date.now() - launched;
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
  const nothing = () => ended(read<Journal>(f.journal)) && !read<Approved>(f.approved);
  if (nothing()) return undefined;
  const mine = onlyLauncher(f.launch);
  try {
    // another one may have settled it meanwhile
    return nothing() ? replaced(h) : decide(h);
  } finally {
    mine.release();
  }
}

/**
 * One launcher at a time: two would copy the tool over each other. The next one goes on when the first has started it, and
 * finds its journal.
 */
function onlyLauncher(dir: string): Instance {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const end = Date.now() + LAUNCHER_MS; ; ) {
    const mine = acquireInstance(dir);
    if (mine) return mine;
    if (Date.now() > end) throw new Error("another start of Loge is preparing an update and does not get ahead");
  }
}
/** Copying the tool takes a moment, with a virus scanner some more. */
const LAUNCHER_MS = 120_000;

/** The update went through while this launcher waited: it is of the version that is gone, and the tool opens the other. */
function replaced(h: Here): Turn | undefined {
  const j = read<Journal>(files(h.dataDir).journal);
  const turn = j?.phase === "confirmed" ? { version: j.to } : j?.phase === "reverted" ? goesBack(j) : undefined;
  return turn?.version === h.version ? undefined : turn;
}

const nextLook = (h: Here) => (ended(read<Journal>(files(h.dataDir).journal)) ? replaced(h) : decide(h));

function decide(h: Here): Turn | "trial" | undefined {
  const f = files(h.dataDir);
  let j = read<Journal>(f.journal);
  const agreed = read<Approved>(f.approved);
  if (instanceHeld(f.dir)) {
    j = read<Journal>(f.journal);
    if (j?.phase === "swapped") return j.to === h.version ? "trial" : { version: j.to };
    if (j && !ended(j)) return j.kind === "back" || j.phase === "reverting" ? goesBack(j) : { version: j.to };
    return replaced(h); // it is done and about to end
  }
  // it was cut short: the power, a restart of the computer
  if (j && !ended(j)) {
    if (j.phase === "swapped" && j.to === h.version) return "trial";
    if (toolComes(f)) return nextLook(h);
    // nothing was changed yet, or somebody has installed a version by hand since
    if (j.phase === "preparing" || ![j.from, j.to].includes(h.version)) {
      const mine = acquireInstance(f.dir);
      const now = read<Journal>(f.journal);
      // the tool has begun meanwhile
      if (!mine || !now || ended(now)) {
        mine?.release();
        return nextLook(h);
      }
      advance(h.dataDir, now, "aborted", "it was cut short");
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
/** As an upper limit: a slow computer, or a conversion of Jellyfin's database. */
export const PROVES_MS = 600_000;

export interface TrialOptions {
  status: () => Promise<Status | undefined>;
  now?: () => number;
  pause?: () => Promise<unknown>;
  limitMs?: number;
  /** each answer, while it waits */
  seen?: (s: Status | undefined) => void;
}

/** What a start waits for, in words for the window. */
export function waitingFor(s: Status | undefined): string {
  if (s?.state !== "running") return "Loge is starting";
  const not = (id: string) => s.services[id] !== "running";
  if (not("jellyfin")) return "Jellyfin is starting";
  if (not("player")) return "The player is starting";
  if (not("aiostreams")) return "AIOStreams is loading";
  return "Everything runs";
}

/** What the window shows while a new version proves itself (scripts/desktop/files/splash.html, state "checking"). */
export interface Checking {
  /** the version on trial, and the one that comes back when it does not work */
  version: string;
  from: string;
  elapsedMs: number;
  /** until the old version is back at the latest */
  leftMs: number;
  waits: string;
}

/**
 * Lines for the window during the trial, between its start and its answer: when what it waits for changes, and every ten
 * seconds besides, so that a window that was hidden meanwhile shows the time that has passed.
 */
export function checking(o: {
  version: string;
  from: string;
  since: number;
  /** when the way back is done at the latest */
  until: number;
  print: (line: string) => void;
  now?: () => number;
}): (waits: string) => void {
  const now = o.now ?? Date.now;
  let last = "";
  let at = Number.NEGATIVE_INFINITY;
  return (waits) => {
    const t = now();
    if (waits === last && t - at < 10_000) return;
    last = waits;
    at = t;
    const progress: Checking = {
      version: o.version,
      from: o.from,
      elapsedMs: t - o.since,
      leftMs: Math.max(0, o.until - t),
      waits,
    };
    o.print(JSON.stringify({ progress }));
  };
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
    o.seen?.(s);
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
    if (now() - since > (o.limitMs ?? PROVES_MS)) return "its services were not ready in time";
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
      const only = onlyLauncher(f.launch);
      try {
        const j = read<Journal>(f.journal);
        // another start was first
        if (!j || ended(j)) return j?.phase === "reverted" ? goesBack(j) : undefined;
        if (instanceHeld(f.dir) || (j.phase === "reverting" && toolComes(f))) return problem ? goesBack(j) : undefined;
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
      } finally {
        only.release();
      }
    },
  };
}
