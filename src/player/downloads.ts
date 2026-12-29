// Films to take along (docs/player.md §2.4.6): the list of downloads, their files, and the one conversion that runs at a
// time. Jellyfin converts, as for playing; this fetches the pieces as the user, keeps them in one file and makes that an
// MP4 (mp4.ts). Everything that is done survives a restart; the users' Jellyfin tokens are only in memory.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { type FileHandle, open, rename, statfs, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { writeDurable } from "../fsutil.ts";
import type { NoFilm } from "./clips.ts";
import { type Download, DownloadErrorSchema, DownloadSchema, MEDIA_PREFIX, TrackSchema } from "./contracts.ts";
import { heightFor } from "./device-profile.ts";
import { queryString, UpstreamError } from "./http.ts";
import { type JellyfinClient, plainId } from "./jellyfin.ts";
import { type MediaSource, PlaybackInfoSchema, tracks } from "./jellyfin-map.ts";
import type { Logger } from "./log.ts";
import { stripToken } from "./media-paths.ts";
import { checkPiece, finish, HEAD_BYTES, head, Mp4Error, sameEncoding, writeAll } from "./mp4.ts";
import type { Playing } from "./playing.ts";
import { isPlaceholder } from "./runtime.ts";
import { authOf, type Session } from "./session.ts";
import { sameFile } from "./stream-names.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A finished file goes so long after its last use, and sooner once every device has loaded it to its end. */
export const KEEP_MS = 3 * DAY;
export const KEEP_LOADED_MS = DAY;
const KEEP_FAILED_MS = DAY;
/** One that is not finished and whose user does not come back. */
const KEEP_WAITING_MS = 7 * DAY;
/** For one user, not finished. */
export const MAX_WAITING = 20;
/** Finished and failed ones for one user; the oldest go. They are only lines in a list, or files that count as room. */
const MAX_LISTED = 200;
/** Of the server's disk, always left alone. */
export const DISK_FREE = 5_000_000_000;
/** Jellyfin keeps every piece until its encoder stops: that happens after so many bytes. */
const RECYCLE_BYTES = 1_000_000_000;
const CHECKPOINT_MS = 15_000;
/** So long a sign-out waits for the conversion at most. */
const RELEASE_MS = 6000;
const TICK_MS = 10_000;
/** The encoder may have to open a source on the internet first, and a slow one takes its time for a piece. */
const PIECE_TIMEOUT_MS = 3 * MINUTE;
/**
 * For a text subtitle Jellyfin reads the whole film first, which for one on the internet takes as long as loading it. It
 * goes on with that when nobody waits any more, so the next try finds it done or further on. Node's fetch waits 5 minutes
 * at most.
 */
const SUBTITLE_TIMEOUT_MS = 4.5 * MINUTE;
const MAX_SUBTITLE_BYTES = 16 * 1024 * 1024;
const MAX_PIECE_BYTES = 256 * 1024 * 1024;
const MAX_PLAYLIST_BYTES = 16 * 1024 * 1024;
const MAX_TRIES = 8;
/** So often a version has to be missing from the title's list before it counts as gone. */
const MAX_MISSING = 3;
/**
 * When to ask again for a film the debrid service did not have, in minutes since the last time. Each look is a request to
 * the service, and some allow only 60 an hour: so there are also two minutes between any two.
 */
const LOOK_AGAIN = [1, 2, 4, 8, 15, 30];
const LOOK_GAP_MS = 2 * MINUTE;
/** What nobody shares never comes. */
export const GIVE_UP_MS = 2 * DAY;
/** Stereo; what is left of the bitrate is for the picture. */
const audioRate = (maxBitrate: number) => (maxBitrate <= 1_500_000 ? 128_000 : 192_000);

const EntrySchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
  userId: z.string(),
  item: DownloadSchema.shape.item,
  sourceId: z.string(),
  maxBitrate: z.number().nullable(),
  height: z.number().nullable(),
  audioIndex: z.number().nullable(),
  audio: TrackSchema.nullable(),
  subtitle: TrackSchema.nullable(),
  burnIn: z.boolean(),
  /** the source comes from the internet */
  remote: z.boolean(),
  /** the original's: `mkv` */
  ext: z.string(),
  /** at most this big */
  estimate: z.number(),
  /** how big it is, once that is known */
  bytes: z.number().nullable(),
  state: z.enum(["queued", "ready", "failed"]),
  error: DownloadErrorSchema.nullable(),
  /** more about it (contracts.ts); absent in a list from before 2026-12-26 */
  detail: z.string().nullable().default(null),
  /** pieces that are safe in the file, where they end there, and how many there will be */
  pieces: z.number(),
  end: z.number(),
  total: z.number().nullable(),
  /** the header the pieces belong to, base64 */
  init: z.string().nullable(),
  createdAt: z.number(),
  usedAt: z.number(),
  /** not used any more; an older version would not read the list without it */
  loaded: z.number().default(0),
  /** since when nobody needs the file any more: every device below has loaded it */
  loadedAt: z.number().nullable(),
  /**
   * The devices that want it (`deviceOf` in routes/downloads.ts), each with how far it has loaded the file without a gap,
   * and when that was the end. Empty for one from an older version: nobody knows them then, so the first to call it off
   * speaks for all, as it was.
   */
  devices: z.record(z.string(), z.object({ loaded: z.number(), loadedAt: z.number().nullable() })).default({}),
  /** the user's devices that have called it off while another one wants it: for them it is gone */
  off: z.array(z.string()).default([]),
  /** the version's name: its id can change */
  sourceName: z.string().nullable().default(null),
  /** the debrid service did not have the film (docs/player.md §2.7j) */
  fetching: z
    .object({
      since: z.number(),
      looks: z.number(),
      /** when to look again; null once it was there */
      at: z.number().nullable(),
      /** what was wished for before the tracks were known */
      language: z.string().nullable(),
      subtitleIndex: z.number(),
    })
    .nullable()
    .default(null),
});
export type Entry = z.infer<typeof EntrySchema>;
export type NewDownload = Pick<
  Entry,
  | "item"
  | "sourceId"
  | "maxBitrate"
  | "height"
  | "audioIndex"
  | "audio"
  | "subtitle"
  | "burnIn"
  | "remote"
  | "ext"
  | "estimate"
  | "bytes"
  | "sourceName"
> & {
  /** the debrid service does not have it yet: what is wished for until the tracks are known */
  missing: Pick<NonNullable<Entry["fetching"]>, "language" | "subtitleIndex"> | null;
};
const FileSchema = z.object({ version: z.literal(1), downloads: z.array(z.unknown()) });

/** Under which id and name Jellyfin has a version now. */
export interface Version {
  id: string;
  name: string | null;
}

export type Refusal = { code: "no-space"; detail: "limit" | "disk" } | { code: "queue-full" };

/** Why a conversion that runs is called off. */
type Stop = "playback" | "removed" | "signed-out" | "closing";
interface Run {
  id: string;
  ctl: AbortController;
  why: Stop | null;
  /** whose sign-in it uses */
  token: string;
  /** it has let go of its file and of the encoder */
  over: Promise<void>;
  started: number;
  /** for the time that is left: from the first piece on */
  since: number | null;
  from: number;
  /** how many pieces there are by now; the entry knows only of the ones that are safe */
  pieces: number | null;
}
/** What is only known while the process runs. */
interface Trouble {
  tries: number;
  /** how often in a row its version was not in the title's list */
  missing: number;
  retryAt: number;
}

/** The conversion cannot go on, and trying again does not help. */
class Failed extends Error {
  readonly reason: Exclude<Entry["error"], null>;
  /** for the user, a code */
  readonly why: NoFilm | null;
  constructor(reason: Exclude<Entry["error"], null>, detail: string, why: NoFilm | null = null) {
    super(detail);
    this.reason = reason;
    this.why = why;
  }
}
/** The list of versions is there without the one that is wanted. A search that broke off looks the same for a while. */
class NotListed extends Error {}
/** The encoder makes something else than before the break. */
class OtherEncoding extends Error {}

export interface DownloadsOptions {
  dir: string;
  now: () => number;
  jellyfin: JellyfinClient;
  playing: Playing;
  logger: Logger;
  /** the most that converted files may take; 0 = off */
  maxBytes: () => number;
  /** the session secret, for the tickets */
  secret: () => string | null;
  /** free bytes on the disk of `dir` (default: asked from the system) */
  free?: () => Promise<number>;
  recycleBytes?: number;
  /** a film the debrid service did not have: what there is now, null while there is none, `gone` when there never will be */
  look: (session: Session, e: Entry) => Promise<NewDownload | null | "gone">;
  /** where the version of a download is now (`versionNow` in download-look.ts) */
  find: (session: Session, ip: string, e: Entry) => Promise<Version | null | undefined>;
}

export class Downloads {
  readonly #o: DownloadsOptions;
  readonly #entries = new Map<string, Entry>();
  /** user → how to ask Jellyfin for them, since the start */
  readonly #sessions = new Map<string, Session>();
  readonly #trouble = new Map<string, Trouble>();
  /** how many are loading a file right now */
  readonly #readers = new Map<string, number>();
  #run: Run | null = null;
  #loop: Promise<void> | null = null;
  #timer: NodeJS.Timeout | null = null;
  #looking: Promise<void> | null = null;
  #lookedAt = Number.NEGATIVE_INFINITY;
  #closed = false;
  #unsaved = false;

  constructor(o: DownloadsOptions) {
    this.#o = o;
    o.playing.onChange = () => this.kick();
    this.#load();
    // what became old while nothing ran, and from now on
    this.tick();
    this.#start();
  }

  get enabled(): boolean {
    return this.#o.maxBytes() > 0;
  }

  // ---------------------------------------------------------------- the list

  #load(): void {
    const file = join(this.#o.dir, "downloads.json");
    if (!existsSync(file)) return; // nothing in this folder is known to be ours
    try {
      for (const raw of FileSchema.parse(JSON.parse(readFileSync(file, "utf8"))).downloads) {
        const e = EntrySchema.safeParse(raw); // one that is broken costs only itself
        if (e.success) this.#entries.set(e.data.id, e.data);
      }
    } catch {
      this.#o.logger.warn("downloads.ignored", { reason: "unreadable" });
    }
    for (const e of [...this.#entries.values()]) {
      if (e.maxBitrate === null) continue;
      const size = sizeOf(this.path(e));
      // finished, but its file is gone or was cut off
      if (e.state === "ready" && size !== e.bytes) this.#entries.delete(e.id);
      else if (e.state === "queued" && size < e.end) {
        // the server ended between the finished file's name and the note of it
        const bytes = sizeOf(join(this.#o.dir, `${e.id}.mp4`));
        if (bytes > e.end) Object.assign(e, { state: "ready", bytes, usedAt: this.#o.now() });
        else startOver(e);
      }
    }
    try {
      const own = new Set([...this.#entries.keys()]);
      for (const name of readdirSync(this.#o.dir))
        if (/^[A-Za-z0-9_-]{16}\.(part|mp4|vtt)$/.test(name) && !own.has(name.slice(0, 16)))
          rmSync(join(this.#o.dir, name), { force: true });
    } catch {
      this.#o.logger.warn("downloads.not-cleaned", {});
    }
  }

  #save(): boolean {
    try {
      mkdirSync(this.#o.dir, { recursive: true });
      const text = JSON.stringify({ version: 1, downloads: [...this.#entries.values()] });
      writeDurable(join(this.#o.dir, "downloads.json"), text, 0o600);
      this.#unsaved = false;
      return true;
    } catch (err) {
      this.#o.logger.warn("downloads.not-written", { detail: said(err) });
      return false;
    }
  }

  /** A converted file; an original stays where it is. */
  path(e: Entry): string {
    return join(this.#o.dir, `${e.id}.${e.state === "ready" ? "mp4" : "part"}`);
  }

  /** Its text subtitle, taken out of the film while that was converted; an original's stays in Jellyfin. */
  subtitlePath(e: Entry): string | null {
    const path = join(this.#o.dir, `${e.id}.vtt`);
    return e.maxBitrate !== null && e.state === "ready" && existsSync(path) ? path : null;
  }

  #delete(e: Entry): void {
    for (const ext of ["part", "mp4", "vtt"]) rmSync(join(this.#o.dir, `${e.id}.${ext}`), { force: true });
  }

  /** The user is here: what waits for them can go on. */
  seen(session: Session): void {
    this.#sessions.set(session.userId, session);
    this.#start();
    this.kick();
  }

  /** The user's, for one of their devices without those it has called off. */
  list(userId: string, device?: string): Entry[] {
    return [...this.#entries.values()]
      .filter((e) => e.userId === userId && !isOff(e, device))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  get(userId: string, id: string, device?: string): Entry | null {
    const e = this.#entries.get(id);
    return e?.userId === userId && !isOff(e, device) ? e : null;
  }

  /** Puts one on the list for this device, or gives it the one that is there. */
  async add(userId: string, want: NewDownload, device: string): Promise<Entry | Refusal> {
    // before the checks, so that nothing waits between them and the new entry
    const free = await this.#free();
    const same = this.list(userId).find((e) => isSame(e, want));
    if (same && same.state !== "failed") {
      // somebody has just seen the film there
      if (same.fetching?.at && !want.missing) same.fetching.at = this.#o.now();
      // Asked for again after it was loaded, it is needed again.
      if (same.devices[device]?.loadedAt !== null) this.#join(same, device);
      same.usedAt = this.#o.now();
      this.#save();
      return same;
    }
    if (same) this.#drop(same);
    const { missing, ...rest } = want;
    const original = want.maxBitrate === null;
    if (!original || missing) {
      const waiting = this.list(userId).filter((e) => e.state === "queued").length;
      if (waiting >= MAX_WAITING) return { code: "queue-full" };
    }
    // One that waits for the service takes no room yet, and nothing is deleted for it: it may never come.
    if (!original && missing && want.estimate > this.#o.maxBytes()) return { code: "no-space", detail: "limit" };
    if (!original && !missing) {
      const no = this.#makeRoom(want.estimate, free);
      if (no) return { code: "no-space", detail: no };
    }
    const now = this.#o.now();
    const e: Entry = {
      ...rest,
      id: randomBytes(12).toString("base64url"),
      userId,
      state: original && !missing ? "ready" : "queued",
      error: null,
      detail: missing ? "not-ready" : null,
      pieces: 0,
      end: HEAD_BYTES,
      total: null,
      init: null,
      createdAt: now,
      usedAt: now,
      loaded: 0,
      loadedAt: null,
      devices: { [device]: { loaded: 0, loadedAt: null } },
      off: [],
      fetching: missing && { ...missing, since: now, looks: 0, at: now + lookIn(0) },
    };
    this.#entries.set(e.id, e);
    for (const old of this.list(userId)
      .filter((x) => x.state !== "queued")
      .slice(MAX_LISTED))
      this.#drop(old);
    this.#save();
    this.#start();
    this.kick();
    return e;
  }

  /** This device does not need it any more. It goes with the last one, and what is being done for it ends. */
  remove(userId: string, id: string, device: string): boolean {
    const e = this.get(userId, id, device);
    if (!e) return false;
    this.#leave(e, device);
    e.off.push(device);
    this.#save();
    return true;
  }

  /** This device is signed out: nothing is kept or made for it. */
  signedOut(device: string): void {
    let left = false;
    for (const e of [...this.#entries.values()]) {
      left ||= isOff(e, device) || device in e.devices;
      e.off = e.off.filter((d) => d !== device);
      if (device in e.devices) this.#leave(e, device);
    }
    if (left) this.#save();
  }

  accounts(): Iterable<string> {
    return new Set([...this.#entries.values()].map((e) => e.userId));
  }

  /** These accounts are gone, on every device. */
  forget(ids: ReadonlySet<string>): void {
    const old = [...this.#entries.values()].filter((e) => ids.has(e.userId));
    for (const e of old) this.#drop(e);
    for (const id of ids) this.#sessions.delete(id);
    if (old.length) this.#save();
  }

  #join(e: Entry, device: string): void {
    e.off = e.off.filter((d) => d !== device);
    e.devices[device] = { loaded: 0, loadedAt: null };
    e.loadedAt = null;
  }

  #leave(e: Entry, device: string): void {
    delete e.devices[device];
    if (Object.keys(e.devices).length) this.#settle(e);
    else this.#drop(e);
  }

  /** Once every device has loaded the file, it only stays as long as there is room. */
  #settle(e: Entry): void {
    if (Object.values(e.devices).every((d) => d.loadedAt !== null)) e.loadedAt ??= this.#o.now();
  }

  #drop(e: Entry): void {
    this.#entries.delete(e.id);
    this.#trouble.delete(e.id);
    if (this.#run?.id === e.id)
      this.#stop("removed"); // it takes its file along when it has let go of it
    else if (e.maxBitrate !== null) this.#delete(e);
  }

  // ---------------------------------------------------------------- room

  async #free(): Promise<number> {
    if (this.#o.free) return this.#o.free();
    try {
      mkdirSync(this.#o.dir, { recursive: true });
      const s = await statfs(this.#o.dir);
      return s.bavail * s.bsize;
    } catch {
      return 0;
    }
  }

  /** Makes sure that `need` more bytes fit; files that nobody needs any more go for it. */
  #makeRoom(need: number, free: number): "limit" | "disk" | null {
    return this.#without(free, (files, left) => {
      const coming = files.reduce((n, e) => n + (e.state === "queued" ? promised(e) - e.end : 0), 0);
      if (this.#used(files) + need > this.#o.maxBytes()) return "limit";
      return left - coming - need - this.#recycle < DISK_FREE ? "disk" : null;
    });
  }

  /** What still stands in the way after as many files as it takes have gone, the ones first that were loaded first. */
  #without<T extends string>(free: number, problem: (files: Entry[], free: number) => T | null): T | null {
    const spare = [...this.#entries.values()]
      .filter((e) => e.maxBitrate !== null && e.loadedAt !== null && !this.#readers.get(e.id))
      .sort((a, b) => (a.loadedAt as number) - (b.loadedAt as number));
    const gone: Entry[] = [];
    let freed = 0;
    for (;;) {
      const files = [...this.#entries.values()].filter((e) => e.maxBitrate !== null && !gone.includes(e));
      const no = problem(files, free + freed);
      if (!no) {
        if (gone.length) this.#unsaved = true;
        for (const e of gone) this.#drop(e);
        return null;
      }
      const next = spare.shift();
      if (!next) return no; // nothing is deleted for a download that does not come
      gone.push(next);
      freed += next.bytes ?? 0;
    }
  }

  /** What converted files take, and will take. */
  #used(entries: Entry[]): number {
    const size = (e: Entry) => (e.state === "ready" ? (e.bytes ?? 0) : e.state === "queued" ? promised(e) : 0);
    return entries.reduce((n, e) => n + (e.maxBitrate === null ? 0 : size(e)), 0);
  }

  get #recycle(): number {
    return this.#o.recycleBytes ?? RECYCLE_BYTES;
  }

  // ---------------------------------------------------------------- loading a file

  /** A device loads the file from `start` on. Tell what went out; `done` once nothing more comes of it. */
  reading(e: Entry, start: number, device: string): { sent: (bytes: number) => void; done: () => void } {
    // from the list, where another device had asked for it: now it wants it, too
    if (!e.devices[device]) this.#join(e, device);
    const its = e.devices[device] as Entry["devices"][string];
    let at = start;
    let open = true;
    this.#readers.set(e.id, (this.#readers.get(e.id) ?? 0) + 1);
    e.usedAt = this.#o.now();
    this.#unsaved = true;
    this.#start();
    return {
      sent: (bytes) => {
        // A look at the end of the file (its index) does not count as having loaded it.
        if (at <= its.loaded) its.loaded = Math.max(its.loaded, at + bytes);
        at += bytes;
        e.usedAt = this.#o.now();
      },
      done: () => {
        if (!open) return;
        open = false;
        const left = (this.#readers.get(e.id) ?? 1) - 1;
        if (left) this.#readers.set(e.id, left);
        else this.#readers.delete(e.id);
        if (e.bytes !== null && its.loaded >= e.bytes) its.loadedAt ??= this.#o.now();
        this.#settle(e);
        this.#unsaved = true;
      },
    };
  }

  // ---------------------------------------------------------------- tickets

  /**
   * The address a phone's own downloader can use: only an address. The ticket is worked out from the device, the
   * download and the session secret, so it is the same after a restart, and ends with either of the two.
   */
  ticket(app: string, id: string): string {
    return `${app}.${this.#mac(app, id)}`;
  }

  /** The device a ticket for this download was made for, or null. */
  ticketFor(ticket: string, id: string): string | null {
    const dot = ticket.lastIndexOf(".");
    const app = ticket.slice(0, Math.max(0, dot));
    const mac = this.#mac(app, id);
    const given = Buffer.from(ticket.slice(dot + 1));
    const want = Buffer.from(mac);
    return app && mac && given.length === want.length && timingSafeEqual(given, want) ? app : null;
  }

  #mac(app: string, id: string): string {
    const secret = this.#o.secret();
    if (!secret) return "";
    return createHmac("sha256", secret).update(`loge-download\n${app}\n${id}`).digest("base64url");
  }

  // ---------------------------------------------------------------- as the contract has it

  shown(e: Entry, app?: string): Download {
    const run = this.#run?.id === e.id && !this.#run.why ? this.#run : null;
    const base = app
      ? `${MEDIA_PREFIX}/t/${this.ticket(app, e.id)}/downloads/${e.id}`
      : `/api/downloads/${encodeURIComponent(e.id)}`;
    const converted = e.maxBitrate !== null;
    const pieces = run?.pieces ?? e.pieces;
    let secondsLeft: number | null = null;
    if (run?.since && e.total && pieces - run.from >= 5) {
      const each = (this.#o.now() - run.since) / (pieces - run.from);
      secondsLeft = Math.round(((e.total - pieces) * each) / 1000);
    }
    return {
      id: e.id,
      state: run ? "converting" : e.state,
      waiting: e.state === "queued" && !run ? this.#waiting(e) : null,
      error: e.error,
      detail: e.detail,
      item: e.item,
      mediaSourceId: e.sourceId,
      maxBitrate: e.maxBitrate,
      height: e.height,
      audio: e.audio,
      subtitle: e.subtitle,
      burnedIn: e.burnIn && e.subtitle !== null,
      progress: e.state === "ready" ? 1 : e.total ? Math.min(1, pieces / e.total) : 0,
      secondsLeft,
      bytes: e.bytes ?? (e.estimate || null),
      exact: e.bytes !== null,
      fileName: fileName(e),
      contentType: converted ? "video/mp4" : (TYPES[e.ext] ?? "application/octet-stream"),
      url: e.state === "ready" ? `${base}/file` : null,
      subtitleUrl:
        e.subtitle?.isText && !e.burnIn && e.state === "ready" && (!converted || this.subtitlePath(e))
          ? `${base}/subtitle.vtt`
          : null,
      createdAt: e.createdAt,
      ...(Object.keys(e.devices).length ? { devices: Object.keys(e.devices).length } : {}),
      expiresAt: e.state === "queued" ? null : this.#expires(e),
    };
  }

  #waiting(e: Entry): Download["waiting"] {
    if (e.fetching?.at) return this.#sessions.has(e.userId) ? "retry" : "sign-in";
    if (this.#o.playing.blocks(e.remote)) return "playback";
    if (!this.#sessions.has(e.userId)) return "sign-in";
    if ((this.#trouble.get(e.id)?.retryAt ?? 0) > this.#o.now()) return "retry";
    return "queue";
  }

  #expires(e: Entry): number {
    if (e.state === "failed") return e.usedAt + KEEP_FAILED_MS;
    if (e.state === "queued") return e.usedAt + KEEP_WAITING_MS;
    return e.usedAt + (e.loadedAt !== null ? KEEP_LOADED_MS : KEEP_MS);
  }

  // ---------------------------------------------------------------- converting

  #start(): void {
    if (this.#timer || this.#closed || !this.#entries.size) return;
    this.#timer = setInterval(() => this.tick(), TICK_MS);
    this.#timer.unref();
  }

  /** Every few seconds: what is old goes, and what may start starts. */
  tick(): void {
    const now = this.#o.now();
    for (const e of [...this.#entries.values()]) {
      if (this.#run?.id === e.id) e.usedAt = now;
      else if (this.#expires(e) <= now && !this.#readers.get(e.id)) {
        this.#drop(e);
        this.#unsaved = true;
      }
    }
    if (this.#unsaved) this.#save();
    this.kick();
    this.#look();
    if (!this.#entries.size && this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  /**
   * This sign-in is about to end. A conversion that uses it needs it once more, to keep its last pieces and to stop the
   * encoder; it goes on when another device of the user comes by.
   */
  async release(session: Session): Promise<void> {
    this.#ended(session);
    if (this.#run?.token !== session.token) return;
    const { over } = this.#run;
    this.#stop("signed-out");
    await Promise.race([over, new Promise((r) => setTimeout(r, RELEASE_MS).unref())]);
  }

  /** Jellyfin does not take this sign-in any more. Another device of the user may have come by since. */
  #ended(session: Session): void {
    if (this.#sessions.get(session.userId)?.token === session.token) this.#sessions.delete(session.userId);
  }

  /** Something changed: a film began or ended, a user came by, a new download. */
  kick(): void {
    const running = this.#run && this.#entries.get(this.#run.id);
    if (running && this.#o.playing.blocks(running.remote)) this.#stop("playback");
    if (this.#loop || this.#closed || !this.#next()) return;
    this.#loop = this.#work().finally(() => {
      this.#loop = null;
      if (this.#next()) this.kick();
    });
  }

  /** Nothing runs any more; for tests. */
  async idle(): Promise<void> {
    while (this.#looking || this.#loop) await (this.#looking ?? this.#loop);
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#stop("closing");
    // a look changes nothing any more
    while (this.#loop) await this.#loop;
    if (this.#unsaved) this.#save();
  }

  #stop(why: Stop): void {
    if (!this.#run) return;
    this.#run.why ??= why;
    this.#run.ctl.abort();
  }

  // ---------------------------------------------------------------- waiting for the debrid service

  /** One film at a time, the one that is due for the longest. */
  #look(): void {
    const now = this.#o.now();
    if (this.#looking || this.#closed || now - this.#lookedAt < LOOK_GAP_MS) return;
    const due = (e: Entry) => e.fetching?.at ?? Number.POSITIVE_INFINITY;
    const e = [...this.#entries.values()]
      .filter((x) => x.state === "queued" && due(x) <= now && this.#sessions.has(x.userId))
      .sort((a, b) => due(a) - due(b))[0];
    if (!e) return;
    this.#lookedAt = now;
    this.#looking = this.#lookFor(e, this.#sessions.get(e.userId) as Session).finally(() => {
      this.#looking = null;
      this.kick();
    });
  }

  async #lookFor(e: Entry, session: Session): Promise<void> {
    let film: NewDownload | null | "gone" | "error" = "error";
    try {
      film = await this.#o.look(session, e);
    } catch (err) {
      const status = err instanceof UpstreamError ? err.status : undefined;
      if (status === 404) film = "gone";
      // asked again as soon as they are back
      if (status === 401) this.#ended(session);
      this.#o.logger.warn("download.not-looked", { detail: said(err), ...(status ? { upstreamStatus: status } : {}) });
      if (status === 401) return;
    }
    if (this.#closed || !this.#entries.has(e.id) || !e.fetching) return;
    const now = this.#o.now();
    if (film === "gone") this.#fail(e, "gone");
    else if (film === null || film === "error") this.#later(e, film === null);
    else {
      const { missing: _, ...found } = film;
      const no = film.maxBitrate === null ? null : this.#makeRoom(film.estimate, await this.#free());
      if (!this.#entries.has(e.id)) return;
      if (no) {
        this.#fail(e, "storage");
        this.#save();
        return;
      }
      Object.assign(e, found);
      e.fetching.at = null;
      this.#trouble.delete(e.id);
      e.detail = null;
      e.usedAt = now;
      if (e.maxBitrate === null) e.state = "ready";
      // for somebody else, or in another size: it is there for them, too
      for (const x of this.#entries.values())
        if (
          x.state === "queued" &&
          x.fetching?.at &&
          x.item.id === e.item.id &&
          sameFile(x.sourceName, [{ Name: e.sourceName }])
        )
          x.fetching.at = now;
      this.#o.logger.info("download.arrived", { user: session.name, ms: now - e.fetching.since });
    }
    this.#save();
  }

  /** The service does not have it (`sure`), or nobody could say. The last look is when the time is over. */
  #later(e: Entry, sure: boolean): void {
    const now = this.#o.now();
    const f = e.fetching ?? { since: now, looks: 0, at: null, language: null, subtitleIndex: -1 };
    e.fetching = f;
    const end = f.since + GIVE_UP_MS;
    if (sure && now >= end) {
      this.#fail(e, "source", "given-up");
      return;
    }
    // Every look has failed in some other way, for a day more.
    if (now >= end + DAY) {
      this.#fail(e, "source");
      return;
    }
    const next = now + lookIn(f.looks);
    f.looks++;
    f.at = now < end ? Math.min(next, end) : next;
    e.detail = "not-ready";
  }

  #fail(e: Entry, reason: Exclude<Entry["error"], null>, detail: string | null = null): void {
    this.#delete(e);
    startOver(e);
    e.state = "failed";
    e.error = reason;
    e.detail = detail;
    e.usedAt = this.#o.now();
  }

  #next(): Entry | undefined {
    if (this.#closed) return undefined;
    return [...this.#entries.values()]
      .filter((e) => e.state === "queued")
      .sort((a, b) => a.createdAt - b.createdAt)
      .find((e) => this.#waiting(e) === "queue");
  }

  async #work(): Promise<void> {
    for (let e = this.#next(); e; e = this.#next()) await this.#convert(e);
  }

  async #convert(e: Entry): Promise<void> {
    const session = this.#sessions.get(e.userId) as Session;
    let over = () => {};
    const run: Run = {
      id: e.id,
      ctl: new AbortController(),
      why: null,
      token: session.token,
      over: new Promise((r) => {
        over = r;
      }),
      started: this.#o.now(),
      since: null,
      from: 0,
      pieces: null,
    };
    this.#run = run;
    const before = e.pieces;
    try {
      mkdirSync(this.#o.dir, { recursive: true });
      let bytes = 0;
      const file = await open(this.path(e), existsSync(this.path(e)) ? "r+" : "w+", 0o600);
      try {
        if (e.pieces === 0) await writeAll(file, head(), 0);
        while (e.total === null || e.pieces < e.total) await this.#leg(e, session, run, file);
        if (e.subtitle?.isText && !e.burnIn) await this.#subtitle(e, session, run.ctl.signal);
        const end = await finish(file, e.end, Buffer.from(e.init ?? "", "base64"));
        // The encoder gave up early without saying so.
        if (e.item.runtimeTicks && end.seconds * 10_000_000 < e.item.runtimeTicks * 0.9)
          throw new Failed("source", `${Math.round(end.seconds)} s`, noFilm(e, end.seconds * 10_000_000));
        bytes = end.bytes;
      } finally {
        await file.close();
      }
      if (run.why) throw new Error("called off");
      // First the file, then the word: a rename that fails must leave a download that is tried again.
      await rename(this.path(e), join(this.#o.dir, `${e.id}.mp4`));
      e.state = "ready";
      e.bytes = bytes;
      e.usedAt = this.#o.now();
      this.#trouble.delete(e.id);
      this.#o.logger.info("download.ready", { user: session.name, ms: this.#o.now() - run.started });
    } catch (err) {
      if (!run.why) await this.#trip(e, err, e.pieces > before, session);
    } finally {
      this.#run = null;
      if (this.#entries.has(e.id)) this.#save();
      // called off meanwhile; a failed one leaves only its line in the list
      if (!this.#entries.has(e.id)) this.#delete(e);
      over();
    }
  }

  /** What an error means for the download: over, or once more later. */
  async #trip(e: Entry, err: unknown, moved: boolean, session: Session): Promise<void> {
    const status = err instanceof UpstreamError ? err.status : undefined;
    const full = (err as NodeJS.ErrnoException).code === "ENOSPC";
    const trouble = this.#trouble.get(e.id) ?? { tries: 0, missing: 0, retryAt: 0 };
    this.#trouble.set(e.id, trouble);
    if (moved) trouble.tries = 0;
    trouble.missing = err instanceof NotListed ? trouble.missing + 1 : 0;
    let reason: Entry["error"] = err instanceof Failed ? err.reason : full ? "storage" : null;
    if (!reason) {
      if (err instanceof OtherEncoding) startOver(e);
      if (status === 401) this.#ended(session);
      // Jellyfin being away is nobody's fault and passes; everything else may not.
      const up = await this.#o.jellyfin.publicInfo().then(
        () => true,
        () => false,
      );
      if (up && status !== 401 && status !== 403) trouble.tries++;
      trouble.retryAt = this.#o.now() + Math.min(5 * MINUTE, 10_000 * 2 ** trouble.tries);
      if (trouble.tries >= MAX_TRIES) reason = "source";
      if (trouble.missing >= MAX_MISSING) reason = "source";
    }
    this.#o.logger.warn(reason && !(err instanceof Failed && err.why) ? "download.failed" : "download.interrupted", {
      reason: reason ?? (err instanceof UpstreamError ? err.kind : (err as Error).name),
      detail: said(err),
      ...(status ? { upstreamStatus: status } : {}),
    });
    if (!reason) return;
    if (err instanceof Failed && err.why) {
      // It was there when it was asked for, or Jellyfin thought so.
      this.#delete(e);
      startOver(e);
      this.#later(e, true);
    } else this.#fail(e, reason, err instanceof NotListed ? "version-gone" : null);
  }

  /** One go of the encoder: until the film is through, or Jellyfin's own copy of the pieces has become too big. */
  async #leg(e: Entry, session: Session, run: Run, file: FileHandle): Promise<void> {
    const { signal } = run.ctl;
    const encoder = await this.#encoder(e, session, signal);
    const first = e.pieces;
    // `e` counts only pieces that were seen to belong to its header: these run ahead
    let { pieces, end } = e;
    let mixed = false;
    /** Jellyfin starts its encoder anew by itself when that one was ended from outside (src/stream-space.ts). */
    const compare = async (stop: AbortSignal) => {
      const init = await this.#fetch(encoder.init, session, stop, MAX_PIECE_BYTES);
      if (e.init === null) e.init = init.toString("base64");
      else if (!sameEncoding(Buffer.from(e.init, "base64"), init)) {
        mixed = true;
        startOver(e);
        throw new OtherEncoding("other encoding");
      }
    };
    const safe = async (stop: AbortSignal) => {
      await compare(stop);
      await file.datasync();
      e.pieces = pieces;
      e.end = end;
      if (this.#entries.has(e.id)) this.#save();
    };
    const wait = e.burnIn && e.subtitle?.isText ? SUBTITLE_TIMEOUT_MS : PIECE_TIMEOUT_MS;
    const fetch = (n: number) =>
      this.#fetch(encoder.pieces[n] as string, session, signal, MAX_PIECE_BYTES, n === first ? wait : undefined);
    let got = 0;
    let saved = this.#o.now();
    try {
      e.total = encoder.pieces.length;
      while (pieces < e.total && got < this.#recycle) {
        let piece: Buffer;
        try {
          piece = await fetch(pieces);
        } catch (err) {
          // The list goes by the length in the film's metadata; the last pieces may not exist. It may as well be the
          // source that broke off: so not at the first refusal, and only while the piece before them still comes.
          const tries = this.#trouble.get(e.id)?.tries ?? 0;
          if (!isRefusal(err) || !pieces || pieces < e.total - 2 || tries < 2) throw err;
          await fetch(pieces - 1);
          const really = await fetch(pieces).then(() => false, isRefusal);
          if (!really) throw err;
          e.total = pieces;
          break;
        }
        if (pieces === first) await compare(signal);
        checkPiece(piece, Buffer.from(e.init as string, "base64"));
        this.#fits(e, end, piece.length, await this.#free());
        await writeAll(file, piece, end);
        end += piece.length;
        pieces++;
        run.pieces = pieces;
        if (run.since === null) {
          run.since = this.#o.now();
          run.from = pieces;
        }
        got += piece.length;
        if (this.#o.now() - saved >= CHECKPOINT_MS) {
          await safe(signal);
          saved = this.#o.now();
        }
      }
      if (pieces > e.pieces) await safe(signal);
    } finally {
      // broken or called off: what came last counts too if Jellyfin still says what it belongs to
      if (pieces > e.pieces && !mixed && run.why !== "removed") await safe(AbortSignal.timeout(5000)).catch(() => null);
      run.pieces = null;
      await encoder.stop();
    }
  }

  /** The disk and the limit, before a piece is written: the size was only an estimate, and others fill the disk, too. */
  #fits(e: Entry, end: number, more: number, free: number): void {
    const no = this.#without(free, (files, left) => {
      if (left - more < DISK_FREE) return "disk nearly full";
      const others = this.#used(files.filter((x) => x.id !== e.id));
      return end + more > e.estimate && others + end + more > this.#o.maxBytes() ? "bigger than thought" : null;
    });
    if (no) throw new Failed("storage", no);
  }

  /** The subtitle in a file of its own. It is not worth the film: when it cannot be had, there is none. */
  async #subtitle(e: Entry, session: Session, signal: AbortSignal): Promise<void> {
    const get = () => {
      const path = `/Videos/${e.item.id}/${e.sourceId}/Subtitles/${e.subtitle?.index}/Stream.vtt`;
      return this.#fetch(path, session, signal, MAX_SUBTITLE_BYTES, SUBTITLE_TIMEOUT_MS);
    };
    try {
      const vtt = await get().catch(async (err) => {
        // The conversion was through without asking for the version again.
        const before = e.sourceId;
        if (e.remote && isRefusal(err)) await this.#prepareRenamed(e, session, signal).catch(() => null);
        if (signal.aborted || e.sourceId === before) throw err;
        return get();
      });
      await writeFile(join(this.#o.dir, `${e.id}.vtt`), vtt, { mode: 0o600 });
    } catch (err) {
      const patience = err instanceof UpstreamError && err.kind === "status" ? 2 : MAX_TRIES - 1;
      if (signal.aborted || (this.#trouble.get(e.id)?.tries ?? 0) < patience) throw err;
      this.#o.logger.warn("download.no-subtitle", { detail: said(err) });
    }
  }

  /** Asks Jellyfin to convert the version with this id. */
  async #prepare(e: Entry, session: Session, sourceId: string) {
    const auth = authOf(session);
    const cap = e.maxBitrate as number;
    const burn = e.burnIn && e.subtitle ? e.subtitle.index : -1;
    const raw = await this.#o.jellyfin
      .call("POST", `/Items/${e.item.id}/PlaybackInfo`, auth, {
        query: { userId: session.userId },
        body: {
          UserId: session.userId,
          DeviceProfile: conversion(cap),
          MaxStreamingBitrate: cap,
          MediaSourceId: sourceId,
          AudioStreamIndex: e.audioIndex ?? undefined,
          SubtitleStreamIndex: burn,
          EnableDirectPlay: false,
          EnableDirectStream: false,
          EnableTranscoding: true,
          AllowVideoStreamCopy: false,
          AllowAudioStreamCopy: false,
          AutoOpenLiveStream: true,
        },
        timeoutMs: MINUTE,
      })
      .catch((err) => {
        if (err instanceof UpstreamError && err.status === 404) throw new Failed("gone", "404");
        throw err;
      });
    const info = PlaybackInfoSchema.parse(raw);
    return { info, src: info.MediaSources.find((m) => plainId(m.Id) === plainId(sourceId)) };
  }

  /** The same for a stream that has a new id by now. Nothing is guessed: another film would be worse than none. */
  async #prepareRenamed(e: Entry, session: Session, signal: AbortSignal) {
    const now = await this.#o.find(session, "unknown", e);
    signal.throwIfAborted();
    if (now === undefined) throw new Error("no versions");
    if (now === null) throw new NotListed("version not in the list");
    const { info, src } = await this.#prepare(e, session, now.id);
    if (src && !noFilm(e, src.RunTimeTicks)) {
      if (info.ErrorCode || !src.MediaStreams?.some((m) => m.Type === "Video"))
        throw new Error("nobody knows what is in it");
      if (!isSameFilm(e, src)) throw new NotListed("another film by that name");
      if (now.id !== e.sourceId) this.#o.logger.info("download.renamed", { user: session.name });
      e.sourceId = now.id;
      e.sourceName = now.name;
      if (this.#entries.has(e.id)) this.#save();
    }
    return { info, src };
  }

  /** Has Jellyfin get ready to convert, and lists the pieces that will come. */
  async #encoder(e: Entry, session: Session, signal: AbortSignal) {
    const auth = authOf(session);
    const cap = e.maxBitrate as number;
    let { info, src } = await this.#prepare(e, session, e.sourceId);
    signal.throwIfAborted();
    if (!src && e.remote) ({ info, src } = await this.#prepareRenamed(e, session, signal));
    signal.throwIfAborted();
    // It was the film when it was asked for; the service has thrown it away since.
    const why = noFilm(e, src?.RunTimeTicks);
    if (why) throw new Failed("source", "a clip", why);
    const master = /^(\/videos\/[0-9a-f-]{32,36}\/)master\.m3u8\?(.*)$/i.exec(src?.TranscodingUrl ?? "");
    if (!master || !info.PlaySessionId) throw new Mp4Error("nothing to convert");
    const [, base = "", rest = ""] = master;
    const query = new URLSearchParams(stripToken(`?${rest}`).slice(1));
    const audio = audioRate(cap);
    // A name of its own: Jellyfin would show the conversion as what the user's device is playing.
    const deviceId = `loge-download-${e.id}`;
    for (const [k, v] of [
      ["DeviceId", deviceId],
      ["AudioBitrate", String(audio)],
      ["VideoBitrate", String(cap - audio)],
      ["CpuCoreLimit", String(Math.max(1, Math.floor(availableParallelism() / 2)))],
    ] as const) {
      for (const old of [...query.keys()]) if (old.toLowerCase() === k.toLowerCase()) query.delete(old);
      query.set(k, v);
    }
    const list = (await this.#fetch(`${base}main.m3u8?${query}`, session, signal, MAX_PLAYLIST_BYTES)).toString("utf8");
    const ok = (uri: string | undefined): string => {
      if (!uri || !/^hls1\/[A-Za-z0-9_]{1,32}\/-?[0-9]{1,6}\.mp4(\?|$)/.test(uri)) throw new Mp4Error("odd playlist");
      return base + stripToken(uri);
    };
    const pieces = list
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .map(ok);
    if (!pieces.length) throw new Mp4Error("empty playlist");
    return {
      init: ok(/#EXT-X-MAP:URI="([^"]*)"/.exec(list)?.[1]),
      pieces,
      stop: () =>
        this.#o.jellyfin
          .call("DELETE", "/Videos/ActiveEncodings", auth, {
            query: { deviceId, playSessionId: info.PlaySessionId as string },
          })
          .then(
            () => undefined,
            () => this.#o.logger.warn("download.encoder-left", { upstream: "jellyfin" }),
          ),
    };
  }

  async #fetch(path: string, session: Session, signal: AbortSignal, max: number, wait = PIECE_TIMEOUT_MS) {
    const res = await this.#o.jellyfin.media(path, {
      method: "GET",
      headers: { Authorization: this.#o.jellyfin.authorization(session, session.token) },
      headerTimeoutMs: wait,
      signals: [signal, AbortSignal.timeout(2 * wait)],
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new UpstreamError("jellyfin", "status", res.status);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body ?? []) {
      size += chunk.byteLength;
      if (size > max) throw new UpstreamError("jellyfin", "invalid");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  /** How long an original is; Jellyfin's own number is wrong for a stream it only knows by its address. */
  async originalSize(session: Session, ip: string, itemId: string, sourceId: string, ext: string, ms = MINUTE) {
    const res = await this.original(session, ip, { itemId, sourceId, ext }, "bytes=0-0", [], ms);
    await res.body?.cancel();
    const n = Number(/\/(\d+)$/.exec(res.headers.get("content-range") ?? "")?.[1] ?? res.headers.get("content-length"));
    return res.ok && Number.isSafeInteger(n) && n > 0 ? n : null;
  }

  /** Looks for an original's new id and notes it. Only a file of exactly the same size is the same. */
  async findAgain(session: Session, ip: string, e: Entry): Promise<void> {
    if (!e.remote || e.maxBitrate !== null || e.bytes === null) return;
    const now = await this.#o.find(session, ip, e);
    if (!now || now.id === e.sourceId) return;
    if ((await this.originalSize(session, ip, e.item.id, now.id, e.ext)) !== e.bytes) return;
    e.sourceId = now.id;
    e.sourceName = now.name;
    if (this.#entries.has(e.id)) this.#save();
    this.#o.logger.info("download.renamed", { user: session.name });
  }

  original(
    session: Session,
    ip: string,
    o: { itemId: string; sourceId: string; ext: string },
    range: string | undefined,
    signals: AbortSignal[],
    headerTimeoutMs = MINUTE,
  ): Promise<Response> {
    const query = queryString({ static: true, mediaSourceId: o.sourceId });
    return this.#o.jellyfin.media(`/Videos/${o.itemId}/stream.${o.ext}${query}`, {
      method: "GET",
      headers: {
        Authorization: this.#o.jellyfin.authorization(session, session.token),
        "Accept-Encoding": "identity",
        ...(ip === "unknown" ? {} : { "X-Forwarded-For": ip }),
        ...(range ? { Range: range } : {}),
      },
      headerTimeoutMs,
      signals,
    });
  }
}

/** Whether `ticks` is only a service's clip in place of the film. */
const noFilm = (e: Entry, ticks: number | null | undefined): NoFilm | null =>
  e.remote && isPlaceholder(ticks, e.item.runtimeTicks, e.item.kind) ? "not-ready" : null;

/** Whether a version by the same name is the film that was asked for: its length and the chosen tracks tell. */
function isSameFilm(e: Entry, src: MediaSource): boolean {
  const ticks = [src.RunTimeTicks, e.item.runtimeTicks];
  if (ticks[0] && ticks[1] && Math.abs(ticks[0] - ticks[1]) > 10_000_000) return false;
  const its = [...tracks(src.MediaStreams, "Audio"), ...tracks(src.MediaStreams, "Subtitle")];
  return [e.audio, e.subtitle].every(
    (t) => !t || its.some((x) => x.index === t.index && x.language === t.language && x.codec === t.codec),
  );
}

/** Jellyfin is there and does not give the piece. */
const isRefusal = (err: unknown): boolean =>
  err instanceof UpstreamError && (err.kind === "status" || err.kind === "timeout");

/** For the log. The system's own messages name the file with its whole path. */
const said = (err: unknown): string => {
  const { code, syscall, message } = err as NodeJS.ErrnoException;
  return syscall ? `${code} ${syscall}` : message;
};

const isOff = (e: Entry, device: string | undefined): boolean => device !== undefined && e.off.includes(device);

/** What a queued one takes in the end; nothing while it waits for the debrid service. */
const promised = (e: Entry): number => (e.fetching?.at ? e.end : Math.max(e.estimate, e.end));

const lookIn = (looks: number): number => (LOOK_AGAIN[looks] ?? LOOK_AGAIN.at(-1) ?? 0) * MINUTE;

/** The same film in the same form. As long as nobody knows the tracks, the language that was wished for stands for them. */
function isSame(e: Entry, want: NewDownload): boolean {
  const { missing } = want;
  const subtitle = (x: Pick<Entry, "subtitle">, wished: number | undefined) => x.subtitle?.index ?? wished ?? -1;
  if (
    e.item.id !== want.item.id ||
    e.maxBitrate !== want.maxBitrate ||
    e.burnIn !== want.burnIn ||
    subtitle(e, e.fetching?.subtitleIndex) !== subtitle(want, missing?.subtitleIndex) ||
    (e.sourceId !== want.sourceId && !sameFile(want.sourceName, [{ Name: e.sourceName }]))
  )
    return false;
  if (want.maxBitrate === null) return true;
  if (!missing) {
    const wished = e.audio || !e.fetching ? undefined : e.fetching.language;
    if (wished === undefined) return e.audioIndex === want.audioIndex;
    return wished === null || wished === want.audio?.language;
  }
  const { language } = missing;
  if (!e.audio) return (e.fetching?.language ?? null) === language;
  return language === null || language === "original" || e.audio.language === language;
}

function startOver(e: Entry): void {
  e.pieces = 0;
  e.end = HEAD_BYTES;
  e.total = null;
  e.init = null;
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return -1;
  }
}

const TYPES: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  webm: "video/webm",
  ts: "video/mp2t",
  m2ts: "video/mp2t",
  avi: "video/x-msvideo",
};

/** "Harbor (2003) 480p.mp4", "Tide Station S01E02 Low Water 480p.mp4": what every system takes as a file name. */
export function fileName(e: Pick<Entry, "item" | "height" | "maxBitrate" | "ext">): string {
  const { item } = e;
  const two = (n: number) => String(n).padStart(2, "0");
  const title =
    item.season !== null && item.episode !== null
      ? `${item.seriesName ?? ""} S${two(item.season)}E${two(item.episode)} ${item.name}`
      : item.year && !item.name.includes(`(${item.year})`)
        ? `${item.name} (${item.year})`
        : item.name;
  const plain = title
    .replace(/[\\/:*?"<>|\p{C}]/gu, " ")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+/, "");
  const short = Array.from(plain).slice(0, 120).join("").trim() || "Film";
  return `${short}${e.height ? ` ${e.height}p` : ""}.${e.maxBitrate === null ? e.ext : "mp4"}`;
}

/** The `DeviceProfile` of a file that plays everywhere: H.264 and stereo AAC. */
function conversion(maxBitrate: number) {
  const width = { 1080: 1920, 720: 1280, 480: 854, 360: 640 }[heightFor(maxBitrate)] ?? 1920;
  const max = (Property: string, n: number) => ({
    Condition: "LessThanEqual",
    Property,
    Value: String(n),
    IsRequired: false,
  });
  return {
    Name: "Loge download",
    MaxStreamingBitrate: maxBitrate,
    MaxStaticBitrate: maxBitrate,
    DirectPlayProfiles: [],
    TranscodingProfiles: [
      {
        Container: "mp4",
        Type: "Video",
        Protocol: "hls",
        VideoCodec: "h264",
        AudioCodec: "aac",
        Context: "Streaming",
        MaxAudioChannels: "2",
        Conditions: [max("Width", width)],
      },
    ],
    CodecProfiles: [
      {
        Type: "Video",
        Codec: "h264",
        Conditions: [
          { Condition: "EqualsAny", Property: "VideoProfile", Value: "high|main", IsRequired: false },
          max("VideoBitDepth", 8),
          max("VideoLevel", 41),
        ],
      },
    ],
    // what is asked for is burnt in
    SubtitleProfiles: [],
  };
}
