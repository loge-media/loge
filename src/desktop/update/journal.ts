// The files of an update, in <data>/updates. A version writes them and the next one reads them, so their fields only grow.
//
//   state.json      what the user chose and the last check (updater.ts, in the running Loge)
//   offer/          the signed manifest, the package, and ready.json once it is checked and laid out for the swap
//   approved.json   the user agreed: the launcher starts the update when no Loge runs
//   journal.json    the update that runs or ran last, and how far it is (tool.ts)
//   trial.json      how the new version does at its first start (trial.ts, in the new launcher)
//   snapshot/       the data folder before the last update
//   program/        the new program before the swap, the old one after it
//   tool/           the program that swaps them: Node and this folder, for nothing of the bundle may be in use then
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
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
    snapshot: at("snapshot"),
    program: at("program"),
    tool: at("tool"),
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
  /** the unpacked new program, where the swap is a rename */
  staged?: string;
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
  target: Target;
  program: Program;
  /** the data folder's logs */
  logs: string;
  staged?: string;
  /** where the old program goes, and what came back from a failed swap */
  previous: string;
  failed: string;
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

export function advance(dataDir: string, j: Journal, phase: Phase, reason?: string): Journal {
  const next = { ...j, phase, since: new Date().toISOString(), ...(reason ? { reason } : {}) };
  write(files(dataDir).journal, next);
  return next;
}

export const ended = (j: Journal | undefined) =>
  !j || j.phase === "confirmed" || j.phase === "reverted" || j.phase === "aborted";

/** How long the way back is kept: the old program and the data from before the update. */
export const KEEP_MS = 7 * 86_400_000;

/** The way back to the version before the last update, while it is kept. */
export function wayBack(
  dataDir: string,
  version: string,
  now = Date.now(),
): { version: string; until: string } | undefined {
  const f = files(dataDir);
  const j = read<Journal>(f.journal);
  if (j?.kind !== "update" || j.phase !== "confirmed" || j.to !== version) return undefined;
  const until = Date.parse(j.since) + KEEP_MS;
  if (!(until > now) || !existsSync(join(f.snapshot, "entries.json"))) return undefined;
  if (j.program.kind !== "deb" && !existsSync(j.previous)) return undefined;
  return { version: j.from, until: new Date(until).toISOString() };
}
