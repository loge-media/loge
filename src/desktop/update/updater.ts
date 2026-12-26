// Updates in the running Loge: looks for a newer release, loads and checks it in the background, and notes what the user
// decides. Nothing is installed from here: the launcher starts that when no Loge runs (handover.ts, tool.ts).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UpdateInfo } from "../../native.ts";
import { download, intact, WrongFile } from "./download.ts";
import { type Found, newest, Unsigned } from "./feed.ts";
import {
  type Approved,
  ended,
  type Journal,
  openUpdates,
  type Ready,
  read,
  remove,
  type State,
  tidy,
  wayBack,
  write,
} from "./journal.ts";
import { cannotAsk } from "./polkit.ts";
import type { Install } from "./program.ts";
import { type Channel, channelOf, compare, readRelease, type Signed, type Source } from "./release.ts";
import { freeSpace } from "./snapshot.ts";

export const EVERY_MS = 6 * 3_600_000;
/** After a check that failed. */
const AGAIN_MS = 30 * 60_000;
/** How often it looks whether a check is due: a computer that slept does not run its timers. */
const TICK_MS = 5 * 60_000;
/** The start of Loge itself comes first. */
const FIRST_MS = 20_000;

export interface UpdaterOptions {
  dataDir: string;
  version: string;
  install?: Install;
  source?: Source;
  log?: (m: string) => void;
  fetcher?: typeof fetch;
  /** Linux: why nobody could be asked for the password now (polkit.ts) */
  asks?: () => string | undefined;
}

export interface Updater {
  info(): UpdateInfo;
  check(): Promise<void>;
  set(s: { channel?: Channel; auto?: boolean }): void;
  download(): Promise<void>;
  cancel(): void;
  /** at the next start, or, with `reopen`, right now: the caller ends Loge then */
  approve(reopen: boolean): void;
  back(reopen: boolean): void;
  later(): void;
  dismiss(): void;
  start(): void;
  close(): Promise<void>;
}

export class NotNow extends Error {}

export function createUpdater(o: UpdaterOptions): Updater {
  const f = openUpdates(o.dataDir);
  const log = o.log ?? (() => {});
  const { install, source } = o;
  const trusted = !!source?.keys.length;
  let offer: Signed | undefined;
  let busy: "checking" | "downloading" | undefined;
  let done = 0;
  let problem: string | undefined;
  let stop: AbortController | undefined;
  let work: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  const state = () => read<State>(f.state) ?? {};
  const save = (s: State) => write(f.state, { ...state(), ...s });
  /** Before Loge ends for it: pkexec without a password dialog would end at once, and the old version open again. */
  const canAsk = () => {
    if (install?.kind !== "deb") return;
    const no = (o.asks ?? cannotAsk)();
    if (no) throw new NotNow(no);
  };
  /** newer than this version; a word that is no version is not */
  const newer = (v: string) => {
    try {
      return compare(v, o.version) > 0;
    } catch {
      return false;
    }
  };
  const channel = (): Channel => state().channel ?? channelOf(o.version);
  const auto = () => state().auto ?? true;
  const pkgOf = (s: Signed | undefined) => (s && install ? s.package(install.target) : undefined);
  const ready = () => {
    const r = read<Ready>(f.ready);
    return r &&
      offer?.release.version === r.version &&
      r.sha256 === pkgOf(offer)?.sha256 &&
      existsSync(join(f.offer, r.file))
      ? r
      : undefined;
  };
  const agreed = () => {
    const a = read<Approved>(f.approved);
    return a?.from === o.version ? a : undefined;
  };

  /** What an earlier start has loaded, asked for its signature again. */
  function recall(): void {
    remove(f.reopen);
    tidy(o.dataDir, o.version);
    try {
      if (!trusted) throw new Error("no key");
      const s = readRelease(readFileSync(f.manifest), readFileSync(f.signature, "utf8"), source?.keys ?? []);
      const wanted = channel() === "beta" || s.release.channel === "stable";
      if (wanted && compare(s.release.version, o.version) > 0) offer = s;
    } catch {}
    if (!offer) remove(f.offer, f.approved);
  }

  function refuse(): void {
    const j = read<Journal>(f.journal);
    if (j?.phase !== "reverted" || j.from !== o.version || j.at === state().refused?.at) return;
    save({
      refused: {
        version: j.to,
        reason: j.reason ?? (j.kind === "back" ? "you went back to the version before it" : "it did not work"),
        at: j.at,
      },
    });
  }

  function keep(found: Found): void {
    if (offer?.release.version === found.release.version && !changed(found)) return;
    remove(f.offer, f.approved);
    mkdirSync(f.offer, { recursive: true, mode: 0o700 });
    writeFileSync(f.manifest, found.bytes, { mode: 0o600 });
    writeFileSync(f.signature, found.signature, { mode: 0o600 });
    offer = found;
  }
  /** The same version, but signed anew: another package. */
  const changed = (found: Found) => pkgOf(offer)?.sha256 !== pkgOf(found)?.sha256;

  /** One thing at a time; the next waits. */
  function next(kind: "checking" | "downloading", job: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (busy || closed) return work;
    busy = kind;
    problem = undefined;
    const mine = new AbortController();
    stop = mine;
    work = job(mine.signal)
      .catch((e: Error) => {
        if (mine.signal.aborted) return;
        log(`update: ${e.message}`);
        problem = plain(e);
        if (kind === "checking") save({ problem });
      })
      .finally(() => {
        busy = undefined;
        stop = undefined;
      });
    return work;
  }

  async function look(): Promise<void> {
    if (!trusted || !source) return;
    await next("checking", async (signal) => {
      // A release without its signature is never taken; it is no reason to fail either: the version here stays, or the
      // newest signed one before it is offered.
      const found = await newest(source, channel(), { signal, ...(o.fetcher ? { fetcher: o.fetcher } : {}) }).catch(
        (e: Error) => {
          if (!(e instanceof Unsigned)) throw e;
          return { unsigned: e.version } as const;
        },
      );
      signal.throwIfAborted();
      const { problem: _, unsigned: __, ...before } = state();
      const unsigned = found?.unsigned;
      write(f.state, {
        ...before,
        lastCheck: new Date().toISOString(),
        ...(unsigned ? { unsigned } : {}),
      } satisfies State);
      if (unsigned) log(`update: Loge ${unsigned} was published without a signature; it is not offered`);
      const signed = found && "release" in found ? found : undefined;
      // Past a release without its signature, the list may be behind: an offer it does not name yet is no reason to go.
      // It is signed, and of this channel.
      const stays = !!unsigned && !!offer && (channel() === "beta" || channelOf(offer.release.version) === "stable");
      const kept = offer?.release.version;
      if (
        signed &&
        compare(signed.release.version, o.version) > 0 &&
        !(stays && kept && compare(kept, signed.release.version) > 0)
      )
        keep(signed);
      else if (stays) return;
      else if (offer && !agreed()) {
        // the release was taken back, or the channel is another one now
        remove(f.offer);
        offer = undefined;
      }
    });
  }

  async function load(): Promise<void> {
    const signed = offer;
    const pkg = pkgOf(signed);
    if (!signed || !pkg || !install || install.cannot || ready()) return;
    const { version } = signed.release;
    await next("downloading", async (signal) => {
      done = 0;
      const need = pkg.size * 1.2;
      if (freeSpace(f.dir) < need)
        throw new Error(`there is not enough room on the disk: ${Math.ceil(need / 1e6)} MB are needed`);
      const path = join(f.offer, pkg.file);
      await download(pkg, path, {
        signal,
        progress: (n) => {
          done = n;
        },
        ...(o.fetcher ? { fetcher: o.fetcher } : {}),
      });
      if (!(await intact(path, pkg, signal))) throw new WrongFile("the package was changed");
      signal.throwIfAborted();
      write(f.ready, { version, file: pkg.file, sha256: pkg.sha256 } satisfies Ready);
      log(`update: Loge ${version} is ready to be installed`);
    });
  }

  async function tick(): Promise<void> {
    const s = state();
    const age = Date.now() - Date.parse(s.lastCheck ?? "");
    // once after every start, then by the clock
    const due = lastTry === Number.NEGATIVE_INFINITY || !(age >= 0 && age < EVERY_MS);
    if (due && Date.now() - lastTry > AGAIN_MS) {
      lastTry = Date.now();
      await look();
    }
    if (auto() && offer && state().refused?.version !== offer.release.version && Date.now() - lastLoad > AGAIN_MS) {
      lastLoad = Date.now();
      await load();
    }
  }
  let lastTry = Number.NEGATIVE_INFINITY;
  let lastLoad = Number.NEGATIVE_INFINITY;

  const agree = (kind: Approved["kind"], to: string, reopen: boolean) => {
    write(f.approved, { kind, from: o.version, to, at: new Date().toISOString() } satisfies Approved);
    if (reopen) writeFileSync(f.reopen, "", { mode: 0o600 });
  };

  try {
    recall();
    refuse();
  } catch (e) {
    // Windows may hold a file of the last update for a moment; Loge itself must start all the same
    log(`update: ${(e as Error).message}`);
  }

  return {
    info: () => {
      const s = state();
      const pkg = pkgOf(offer);
      const a = agreed();
      const j = read<Journal>(f.journal);
      const way = wayBack(o.dataDir, o.version);
      const r = ready();
      return {
        version: o.version,
        channel: channel(),
        auto: auto(),
        trusted,
        ...(install?.cannot
          ? { cannot: install.cannot }
          : install
            ? {}
            : { cannot: "There are no packages for this system." }),
        page: source?.releases ?? "",
        ...(s.lastCheck ? { checked: s.lastCheck } : {}),
        ...((problem ?? s.problem) ? { problem: problem ?? s.problem } : {}),
        ...(s.unsigned && newer(s.unsigned) ? { unsigned: s.unsigned } : {}),
        phase:
          busy ??
          (a?.kind === "update" && r ? "agreed" : r ? "ready" : offer ? "offered" : s.lastCheck ? "current" : "new"),
        ...(offer
          ? {
              offer: {
                version: offer.release.version,
                channel: offer.release.channel,
                created: offer.release.created,
                changes: offer.release.changes,
                page: offer.release.page,
                ...(pkg ? { size: pkg.size } : {}),
              },
            }
          : {}),
        ...(busy === "downloading" && pkg ? { progress: { done, total: pkg.size } } : {}),
        ...(offer && s.refused?.version === offer.release.version ? { refused: s.refused.reason } : {}),
        ...(j && ended(j) && j.at !== s.seen
          ? {
              last: {
                kind: j.kind,
                from: j.from,
                to: j.to,
                at: j.since,
                result:
                  j.phase === "confirmed"
                    ? "done"
                    : j.phase === "aborted"
                      ? "aborted"
                      : j.kind === "back"
                        ? "done"
                        : "reverted",
                ...(j.reason ? { reason: j.reason } : {}),
              } as const,
            }
          : {}),
        ...(way ? { back: way } : {}),
      };
    },
    check: look,
    set: (s) => {
      if (s.channel && s.channel !== channel()) {
        // what was found is of the other channel; an update that was agreed to stays
        stop?.abort();
        save({ channel: s.channel });
        lastTry = Number.NEGATIVE_INFINITY;
        void work.then(look);
      }
      if (s.auto !== undefined) save({ auto: s.auto });
    },
    download: load,
    cancel: () => stop?.abort(),
    approve: (reopen) => {
      const r = ready();
      if (!r) throw new NotNow("the new version is not ready yet");
      if (install?.cannot) throw new NotNow(install.cannot);
      canAsk();
      agree("update", r.version, reopen);
    },
    back: (reopen) => {
      const way = wayBack(o.dataDir, o.version);
      if (!way) throw new NotNow("there is no earlier version to go back to");
      canAsk();
      agree("back", way.version, reopen);
    },
    later: () => remove(f.approved, f.reopen),
    dismiss: () => {
      const j = read<Journal>(f.journal);
      if (j) save({ seen: j.at });
    },
    start: () => {
      if (!trusted) return;
      const soon = setTimeout(() => void tick(), FIRST_MS);
      timer = setInterval(() => void tick(), TICK_MS);
      soon.unref();
      timer.unref();
    },
    close: async () => {
      closed = true;
      clearInterval(timer);
      stop?.abort();
      await work;
    },
  };
}

/** fetch says "fetch failed" and hides the rest. */
function plain(e: Error): string {
  const { cause } = e;
  if (e.name === "TimeoutError") return "the server did not answer in time";
  if (e.message !== "fetch failed") return e.message;
  const code = (cause as { code?: string } | undefined)?.code;
  return code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "ENETUNREACH"
    ? "there is no connection to the internet"
    : `the server cannot be reached${code ? ` (${code})` : ""}`;
}
