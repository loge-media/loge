// The files of an update, in <data>/updates. A version writes them and the next one reads them, so their fields only grow.
//
//   state.json      what the user chose and the last check (updater.ts, in the running Loge)
//   offer/          the signed manifest, the package, and ready.json once that is loaded and checked
//   approved.json   the user agreed: the launcher starts the update when no Loge runs
//   journal.json    the update that runs or ran last, and how far it is (tool.ts)
//   trial.json      how the new version does at its first start (trial.ts, in the new launcher)
//   way.json        the way back: the last update that was confirmed. The next one leaves it alone until it is confirmed itself
//   before-<v>/     the data folder as version <v> left it; with ".replaced", what a return to <v> put aside
//   program/        the new program right before the swap, the old one after it
//   launch/         the lock of the launcher that prepares the tool (handover.ts)
//   tool/           the program that swaps them: Node and this folder, for nothing of the bundle may be in use then

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeDurable } from "../../fsutil.ts";
import type { Channel, Target } from "./release.ts";

export const updatesDir = (dataDir: string) => join(dataDir, "updates");

export function files(dataDir: string) {
  const dir = updatesDir(dataDir);
  const at = (...p: string[]) => join(dir, ...p);
  return {
    dir,
    state: at("state.json"),
    offer: at("offer"),
    manifest: at("offer", "loge-release.json"),
    signature: at("offer", "loge-release.json.minisig"),
    ready: at("offer", "ready.json"),
    approved: at("approved.json"),
    journal: at("journal.json"),
    trial: at("trial.json"),
    /** Loge's own window starts Loge again when this is there, instead of saying that it has stopped */
    reopen: at("reopen"),
    way: at("way.json"),
    program: at("program"),
    launch: at("launch"),
    tool: at("tool"),
    /** the last dialog of the tool, so that a start right after it does not show a second one */
    said: at("said.json"),
  };
}

export type Mode = "window" | "browser" | "background";

/** The installed program: how it was installed decides how it is replaced (program.ts). */
export interface Program {
  kind: "deb" | "app" | "folder";
  /** /opt/loge-desktop, …/Loge.app, or the folder of the Windows installer */
  path: string;
}

export interface Ready {
  version: string;
  file: string;
  sha256: string;
}

export interface Approved {
  kind: "update" | "back";
  from: string;
  to: string;
  at: string;
}

/**
 * preparing: nothing is changed yet. swapping: the program is being replaced. swapped: the new version has to prove itself.
 * reverting: the old program and data are being put back. The others are ends.
 */
export type Phase = "preparing" | "swapping" | "swapped" | "reverting" | "confirmed" | "reverted" | "aborted";

export interface Journal {
  kind: "update" | "back";
  phase: Phase;
  from: string;
  to: string;
  at: string;
  /** when the phase changed last */
  since: string;
  /** when a launcher started the tool for it last */
  launched?: string;
  /** when a tool ended without getting to one of the ends: the next start goes on at once */
  left?: string;
  target: Target;
  program: Program;
  /** the data folder's logs */
  logs: string;
  /** where the new program is unpacked, where the old one goes, and what came back from a failed swap */
  staged: string;
  previous: string;
  failed: string;
  /** where the data from before the update goes */
  snapshot: string;
  mode: Mode;
  /** processes that must be gone first: the launcher and the window that started it */
  wait: number[];
  /** an update that did not go through, in words for the user */
  reason?: string;
}

export interface Trial {
  version: string;
  build: string;
  state: "running" | "ok" | "failed";
  at: string;
  /** the running Loge, and the launcher with the window it belongs to */
  pid?: number;
  wait: number[];
  reason?: string;
}

export interface State {
  channel?: Channel;
  /** download without being asked; installing always asks */
  auto?: boolean;
  lastCheck?: string;
  /** why the last check failed */
  problem?: string;
  /** the newest release, published without its signature: not offered, the version here stays */
  unsigned?: string;
  /** a version that was tried and taken back: offered again only when the user asks */
  refused?: { version: string; reason: string; at: string };
  /** the last result the user has seen, by the journal's `at` */
  seen?: string;
}

/** Undefined for a file that is not there or not whole: every one of them can be done without. */
export function read<T>(path: string): T | undefined {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return v && typeof v === "object" ? (v as T) : undefined;
  } catch {
    return undefined;
  }
}

export function write(path: string, value: unknown): void {
  writeDurable(path, `${JSON.stringify(value, null, 2)}\n`, 0o600);
}

export function openUpdates(dataDir: string) {
  const f = files(dataDir);
  mkdirSync(f.dir, { recursive: true, mode: 0o700 });
  return f;
}

export const remove = (...paths: string[]) => {
  for (const p of paths) if (existsSync(p)) rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
};

/**
 * The same for what is only in the way. What cannot be removed (in use, somebody else's, not allowed) must not keep an
 * update from its end, nor Loge from starting: it stays until tidy() gets it.
 */
export const clear = (...paths: string[]) => {
  for (const p of paths)
    try {
      rmSync(p, { recursive: true, force: true });
    } catch {}
};

/** `path`, or the first name after it that is free, for something may lie there that cannot be removed. */
export function vacant(path: string, ...withIt: string[]): string {
  const [, name = path, end = ""] = /^(.*?)(\.app)?$/s.exec(path) ?? [];
  for (let n = 1; ; n++) {
    const p = n === 1 ? path : `${name}-${n}${end}`;
    const all = [p, ...withIt.map((s) => `${p}${s}`)];
    clear(...all);
    if (!all.some((a) => existsSync(a))) return p;
  }
}

export function advance(dataDir: string, j: Journal, phase: Phase, reason?: string): Journal {
  const next = { ...j, phase, since: new Date().toISOString(), ...(reason ? { reason } : {}) };
  write(files(dataDir).journal, next);
  return next;
}

export const ended = (j: Journal | undefined) =>
  !j || j.phase === "confirmed" || j.phase === "reverted" || j.phase === "aborted";

/** How long the way back is kept: the old program and the data from before the update. */
export const KEEP_MS = 7 * 86_400_000;

/** Where a return to the old version puts the data of the new one. */
export const REPLACED = ".replaced";
export const aside = (j: Journal) => `${j.snapshot}${REPLACED}`;

/** The new version has proved itself. Only now the way back leads to the one before it, and what an older one needed goes. */
export function confirm(dataDir: string, j: Journal): Journal {
  const f = files(dataDir);
  const older = read<Journal>(f.way);
  write(f.way, { ...j, phase: "confirmed", since: new Date().toISOString() } satisfies Journal);
  const done = advance(dataDir, j, "confirmed");
  clear(f.trial, f.offer);
  if (older && older.snapshot !== j.snapshot) clear(older.snapshot, older.previous);
  return done;
}

/** The way back to the version before the last update, while it is kept. */
export function wayBack(
  dataDir: string,
  version: string,
  now = Date.now(),
): { version: string; until: string } | undefined {
  const j = read<Journal>(files(dataDir).way);
  if (j?.to !== version) return undefined;
  const until = Date.parse(j.since) + KEEP_MS;
  if (!(until > now) || !existsSync(join(j.snapshot, "entries.json"))) return undefined;
  if (j.program.kind !== "deb" && !existsSync(j.previous)) return undefined;
  return { version: j.from, until: new Date(until).toISOString() };
}

/** Takes a disk image (macOS) out again, whose update was cut short: its folder cannot be removed before. */
export function eject(mount: string): void {
  if (existsSync(mount))
    spawnSync("/usr/bin/hdiutil", ["detach", "-force", mount], { stdio: "ignore", timeout: 60_000 });
  clear(mount);
}

/** Removes what no way back needs any more. Only while no update runs. */
export function tidy(dataDir: string, version: string): void {
  const f = files(dataDir);
  const j = read<Journal>(f.journal);
  if (!j || !ended(j)) return;
  const keep = new Set<string>();
  const way = wayBack(dataDir, version) ? read<Journal>(f.way) : undefined;
  if (way) keep.add(way.snapshot).add(way.previous);
  else remove(f.way);
  if (j.phase === "reverted" && Date.now() - Date.parse(j.since) < KEEP_MS) keep.add(aside(j));
  const sweep = (dir: string, ours: RegExp) => {
    for (const e of existsSync(dir) ? readdirSync(dir) : [])
      if (ours.test(e) && !keep.has(join(dir, e))) {
        if (e.endsWith(".image")) eject(join(dir, e));
        else clear(join(dir, e));
      }
  };
  sweep(dirname(j.snapshot), /^before-/);
  if (j.program.kind !== "deb") sweep(dirname(j.previous), /^(previous-|failed|staged)/);
  clear(f.tool, f.trial, f.said);
}
