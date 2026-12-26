// The logs of the last panel runs in <dataDir>/logs: what explains a result once the next run or a restart has cleared
// the lines from memory. Text comes in without secrets (src/scrub.ts), and only the user Loge runs as may read it.
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";

/** `at` of the run's start with ":" and "." replaced, and its kind. Loge Desktop keeps other files in that folder. */
const NAME = /^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z-(apply|test|update|rollback)\.log$/;
const KEEP = 10;
/** A run writes a few KB; one that fills more than this repeats itself. */
const MAX_BYTES = 1_000_000;

export interface RunLogFile {
  name: string;
  kind: string;
  at: string;
  size: number;
}

const dirOf = (dataDir: string) => join(dataDir, "logs");

/** The kept logs, newest first. */
export function listRunLogs(dataDir: string): RunLogFile[] {
  let names: string[];
  try {
    names = readdirSync(dirOf(dataDir));
  } catch {
    return [];
  }
  return names
    .flatMap((name) => {
      const m = NAME.exec(name);
      const s = m && lstatSync(join(dirOf(dataDir), name), { throwIfNoEntry: false });
      if (!m || !s?.isFile()) return [];
      return [{ name, kind: m[6] ?? "", at: `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`, size: s.size }];
    })
    .sort((a, b) => (a.name < b.name ? 1 : -1));
}

/** One of them; undefined for any name that is not a run's log. */
export function readRunLog(dataDir: string, name: string): string | undefined {
  if (!listRunLogs(dataDir).some((f) => f.name === name)) return undefined;
  return readFileSync(join(dirOf(dataDir), name), "utf8");
}

export interface RunLogWriter {
  name: string;
  write: (line: string) => void;
  close: () => void;
}

/** A new log, and the oldest ones beyond KEEP gone. A disk that takes no file must not stop a run: then there is none. */
export function startRunLog(dataDir: string, kind: string, at: string): RunLogWriter | undefined {
  const name = `${at.replace(/[:.]/g, "-")}-${kind}.log`;
  if (!NAME.test(name)) return undefined;
  let fd: number | undefined;
  let size = 0;
  const failed = (e: unknown) => console.error(`the run's log is not kept: ${(e as Error).message}`);
  const close = () => {
    try {
      if (fd !== undefined) closeSync(fd);
    } catch {}
    fd = undefined;
  };
  try {
    mkdirSync(dirOf(dataDir), { recursive: true, mode: 0o700 });
    for (const f of listRunLogs(dataDir).slice(KEEP - 1)) rmSync(join(dirOf(dataDir), f.name), { force: true });
    fd = openSync(join(dirOf(dataDir), name), "wx", 0o600);
  } catch (e) {
    failed(e);
    return undefined;
  }
  return {
    name,
    close,
    write: (line) => {
      if (fd === undefined) return;
      try {
        size += writeSync(fd, `${line}\n`);
        if (size < MAX_BYTES) return;
        writeSync(fd, "(the rest is left out: the log is too long)\n");
        close();
      } catch (e) {
        failed(e);
        close();
      }
    },
  };
}
