// Keeps Jellyfin's conversions from filling the disk (docs/player.md, "Room for conversions").
//
// Jellyfin writes what it converts or repacks into its cache folder, as fast as the source delivers. Its own switches do
// not cover a streamed title: the throttle works for files only, and deleting old segments (which Loge switches on, see
// `transcoding` in src/wire/jellyfin.ts) frees what was watched, not what lies ahead. So while the disk is short of room,
// Loge holds back a conversion that is far ahead of its viewer (SIGSTOP). Meanwhile Jellyfin goes on deleting what was
// watched. In good time before the viewer gets there Loge ends the held conversion: Jellyfin starts a new one by itself at
// the first segment that is missing. It is not simply let go on, because the source may have closed the idle connection:
// ffmpeg would then finish the segment it was writing as if it were complete, and seconds of the film would be missing.
import { statfsSync } from "node:fs";
import { type Config, isAdopted } from "./config.ts";
import type { Docker } from "./docker.ts";

/** Below this much free space conversions are held back, until there is ENOUGH. */
export const LOW = 5 * 2 ** 30;
const ENOUGH = LOW + 2 ** 30;
/** Seconds of film between the viewer and the newest segment. */
const HOLD_AHEAD = 240;
const END_AHEAD = 120;

export interface Conversion {
  pid: number;
  held: boolean;
  /** seconds the conversion is ahead of what was last asked for; undefined when that cannot be told */
  ahead?: number;
  /** the segment it is writing */
  writing?: string;
}

/**
 * Prints the free bytes ("D"), every ffmpeg that writes HLS segments ("P") and its segments ("F"). A segment that was read
 * after it was written has been sent to a player: that works with relatime, Linux' default, and needs no report by the app.
 */
export const LOOK = `
dir=/cache
for p in /proc/[0-9]*; do
  line=$({ tr '\\0' '\\n' <"$p/cmdline"; } 2>/dev/null | awk '
    last=="-hls_time"{t=$0} last=="-start_number"{n=$0} last=="-hls_segment_filename"{f=$0} {last=$0}
    END{if(f!="")print t+0, n+0, f}')
  [ -n "$line" ] || continue
  read -r time start file <<E
$line
E
  dir=\${file%/*}; name=\${file##*/}
  echo "P \${p#/proc/} $(awk '/^State/{print $2}' "$p/status") $time $start $file"
  find "$dir" -maxdepth 1 -name "\${name%\\%d*}*" ! -name '*.m3u8' -printf 'F %A@ %T@ %f\\n' | sed "s/ \${name%\\%d*}\\([0-9]*\\)[^ ]*$/ \\1/"
done
df -PB1 "$dir" | awk 'END{print "D", $2, $4}'`;

export interface Look {
  total: number;
  free: number;
  conversions: Conversion[];
}

export function parseLook(out: string): Look {
  const look: Look = { total: 0, free: 0, conversions: [] };
  let segments: { read: number; written: number; index: number }[] = [];
  let current: { pid: number; held: boolean; time: number; start: number; file: string } | undefined;
  const finish = () => {
    if (!current) return;
    const { pid, held, time, start, file } = current;
    const newest = segments.reduce<(typeof segments)[0] | undefined>(
      (a, s) => (a && a.written >= s.written ? a : s),
      undefined,
    );
    const seen = segments
      .filter((s) => s.read > s.written)
      .reduce<(typeof segments)[0] | undefined>((a, s) => (a && a.read >= s.read ? a : s), undefined);
    // nobody asked for anything yet, or not since a jump: the viewer is where this conversion started
    const at = Math.max(seen?.index ?? start, start);
    look.conversions.push({
      pid,
      held,
      ...(newest && seen && time > 0 ? { ahead: (newest.index - at) * time } : {}),
      ...(newest ? { writing: file.replace("%d", String(newest.index)) } : {}),
    });
    current = undefined;
    segments = [];
  };
  for (const line of out.split("\n")) {
    const f = line.split(" ");
    if (f[0] === "P") {
      finish();
      current = {
        pid: Number(f[1]),
        held: f[2] === "T",
        time: Number(f[3]),
        start: Number(f[4]),
        file: f.slice(5).join(" "),
      };
    } else if (f[0] === "F" && f[3]) segments.push({ read: Number(f[1]), written: Number(f[2]), index: Number(f[3]) });
    else if (f[0] === "D") Object.assign(look, { total: Number(f[1]), free: Number(f[2]) });
  }
  finish();
  return look;
}

/** Which conversions to hold back, and which held ones to end. */
export function decide({ free, conversions }: Look): { hold: Conversion[]; end: Conversion[] } {
  return {
    hold: conversions.filter((c) => !c.held && free < LOW && (c.ahead ?? 0) > HOLD_AHEAD),
    end: conversions.filter((c) => c.held && (free > ENOUGH || (c.ahead ?? 0) < END_AHEAD)),
  };
}

/** What an exec costs is not worth it every few seconds: look at least this often, and at every turn while it matters. */
const LOOK_EVERY_MS = 5 * 60_000;
const NAME = "loge-jellyfin";

type Exec = Pick<Docker, "inspect" | "exec">;

export class StreamSpace {
  private readonly docker: Exec;
  private readonly config: () => Config | undefined;
  private readonly local: () => { total: number; free: number } | undefined;
  private readonly log: (m: string) => void;
  /** what the last look saw; undefined: look again, whatever the disk says */
  private last?: { at: number; sameDisk: boolean; held: boolean };
  private quiet = true;

  constructor(
    docker: Exec,
    config: () => Config | undefined,
    /** the disk of Loge's own folder: usually Docker's, like Jellyfin's cache */
    local: () => { total: number; free: number } | undefined,
    log: (m: string) => void = console.log,
  ) {
    this.docker = docker;
    this.config = config;
    this.local = local;
    this.log = log;
  }

  /** One look, and what follows from it. */
  async turn(now = Date.now()): Promise<void> {
    const disk = this.local();
    const { last } = this;
    if (last && !last.held && now - last.at < LOOK_EVERY_MS && last.sameDisk && disk && disk.free >= LOW) return;
    const config = this.config();
    if (!config || isAdopted(config, "jellyfin")) return;
    const id = await this.running();
    if (!id) return;
    const look = parseLook((await this.docker.exec(id, ["sh", "-c", LOOK])).output);
    const { hold, end } = decide(look);
    for (const c of hold) await this.docker.exec(id, ["sh", "-c", `kill -STOP ${c.pid}`]);
    for (const c of end) await this.end(id, c);
    const held = hold.length > 0 || look.conversions.some((c) => c.held && !end.includes(c));
    if (held && this.quiet)
      this.log(
        `jellyfin: ${(look.free / 2 ** 30).toFixed(1)} GB free, so conversions wait for their viewer (Loge keeps about ${LOW / 2 ** 30} GB free)`,
      );
    this.quiet = !held;
    this.last = { at: now, sameDisk: disk?.total === look.total, held };
  }

  /** Loge ends: nobody would end a held conversion, and its viewer would wait for ever. */
  async release(): Promise<void> {
    if (!this.last?.held) return;
    const id = await this.running();
    if (!id) return;
    const { conversions } = parseLook((await this.docker.exec(id, ["sh", "-c", LOOK])).output);
    for (const c of conversions) if (c.held) await this.end(id, c);
  }

  /** The unfinished segment goes too: Jellyfin would send it as it is, and starts anew at the first one missing. */
  private async end(id: string, { pid, writing }: Conversion): Promise<void> {
    await this.docker.exec(id, [
      "sh",
      "-c",
      'kill -KILL "$1"; [ -z "$2" ] || rm -f -- "$2"',
      "sh",
      String(pid),
      writing ?? "",
    ]);
  }

  private async running(): Promise<string | undefined> {
    const c = await this.docker.inspect(NAME);
    return c?.State.Running ? c.Id : undefined;
  }
}

/** The free space of a folder's disk. */
export function diskOf(path: string): { total: number; free: number } | undefined {
  try {
    const s = statfsSync(path);
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
  } catch {
    return undefined;
  }
}

/** A turn every ten seconds: at ten times playing speed that is under a gigabyte for all but the largest films. */
export function keepStreamSpace(space: StreamSpace, everyMs = 10_000): () => void {
  let running = false;
  const t = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await space.turn();
    } catch {
      // Jellyfin restarts, Docker is busy: the next turn is soon
    } finally {
      running = false;
    }
  }, everyMs);
  t.unref();
  return () => clearInterval(t);
}
