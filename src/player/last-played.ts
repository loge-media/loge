// Which version a user played last of a title, and how long that file is, so that "Resume" takes the same one on every
// device. Jellyfin keeps the position and Gelato lists the version it belongs to first, but the stream listed first
// always carries the title's own id: once the list changes, that id is another file (seen on Jellyfin 12.2 with Gelato
// 0.26.27). So the player notes the file itself. Only ids, a length and a time are stored; the names stay in Jellyfin.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writeDurable } from "../fsutil.ts";
import type { LastVersion } from "./contracts.ts";
import { plainId } from "./jellyfin.ts";
import { type Dto, fileRuntime, isStreamOnly, isUnsure, type MediaSource } from "./jellyfin-map.ts";

/** `id` and `tag`: the source's id and ETag as Jellyfin gave them when it was opened. */
const NoteSchema = z.object({ id: z.string(), tag: z.string(), runtime: z.number().nullable(), at: z.number() });
type Note = z.infer<typeof NoteSchema>;
const StoredSchema = z.object({ version: z.literal(1), notes: z.record(z.string(), z.unknown()) });

/** The oldest go first. */
const MAX_NOTES = 5_000;
const MAX_SESSIONS = 200;
/** Jellyfin may run on another computer, whose clock differs a little. */
const CLOCKS_MS = 60_000;

/**
 * The file behind a source: its id, but for the stream that carries the title's id. Gelato names the file in the ETag;
 * for a file in the library that is a checksum, and the id is the file's.
 */
const fileOf = (item: Pick<Dto, "Id" | "LocationType">, s: Pick<Note, "id" | "tag">): string =>
  isStreamOnly(item) && s.id === plainId(item.Id) && s.tag ? s.tag : s.id;

/**
 * Whether playing a version moves the title's resume point. A stream does: Gelato copies its position to the title, and
 * its source has its own id as ETag. Files in the library each have a position of their own (Jellyfin 12.2), and the
 * title shows the one of the file with its id.
 */
const movesTitle = (item: Pick<Dto, "Id" | "LocationType">, s: Pick<Note, "id" | "tag">): boolean =>
  isStreamOnly(item) || s.id === plainId(item.Id) || s.id === s.tag;

/** A note's key is `<user id>:<title id>`. */
const userOf = (key: string): string => key.slice(0, key.indexOf(":"));

const namesOf = (s: MediaSource) => ({ id: plainId(s.Id), tag: plainId(s.ETag ?? "") });

export class LastPlayed {
  readonly #file: string;
  readonly #now: () => number;
  readonly #failed: (reason: string) => void;
  #notes: Map<string, Note> | null = null;
  /** play session → the file it plays, until its last report */
  readonly #sessions = new Map<string, Omit<Note, "at">>();

  constructor(dataDir: string, now: () => number, failed: (reason: string) => void) {
    this.#file = join(dataDir, "last-played.json");
    this.#now = now;
    this.#failed = failed;
  }

  #all(): Map<string, Note> {
    if (this.#notes) return this.#notes;
    this.#notes = new Map();
    try {
      if (existsSync(this.#file)) {
        const { notes } = StoredSchema.parse(JSON.parse(readFileSync(this.#file, "utf8")));
        for (const [key, value] of Object.entries(notes)) {
          const note = NoteSchema.safeParse(value); // one broken note costs only itself
          if (note.success) this.#notes.set(key, note.data);
        }
      }
    } catch {
      // Without it a title resumes as Jellyfin lists it; written anew with the next playback.
    }
    return this.#notes;
  }

  /** A version was opened. */
  opened(playSessionId: string, s: MediaSource): void {
    this.#sessions.set(playSessionId, { ...namesOf(s), runtime: s.RunTimeTicks ?? null });
    if (this.#sessions.size > MAX_SESSIONS) this.#sessions.delete(this.#sessions.keys().next().value as string);
  }

  /** Jellyfin has a report of this playback. Written at the start and the end, in between only remembered. */
  reported(userId: string, itemId: string, playSessionId: string, event: "start" | "progress" | "stop"): void {
    const played = this.#sessions.get(playSessionId);
    if (!played) return;
    if (event === "stop") this.#sessions.delete(playSessionId);
    const notes = this.#all();
    const key = `${userId}:${itemId}`;
    notes.delete(key);
    notes.set(key, { ...played, at: this.#now() });
    while (notes.size > MAX_NOTES) notes.delete(notes.keys().next().value as string);
    if (event !== "progress") this.#save();
  }

  accounts(): Set<string> {
    return new Set([...this.#all().keys()].map(userOf));
  }

  forget(ids: ReadonlySet<string>): void {
    const notes = this.#all();
    const old = [...notes.keys()].filter((key) => ids.has(userOf(key)));
    for (const key of old) notes.delete(key);
    if (old.length) this.#save();
  }

  #save(): void {
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      writeDurable(this.#file, JSON.stringify({ version: 1, notes: Object.fromEntries(this.#all()) }), 0o600);
    } catch (err) {
      this.#failed((err as Error).message);
    }
  }

  /** The version the title's resume point belongs to; null without a resume point, or when nobody knows. */
  of(userId: string, item: Dto): LastVersion | null {
    if (!item.UserData?.PlaybackPositionTicks) return null;
    const sources = item.MediaSources ?? [];
    const note = this.#all().get(`${userId}:${plainId(item.Id)}`);
    const last = Date.parse(item.UserData.LastPlayedDate ?? "");
    // Played later somewhere else, such as in a Jellyfin app: the note is out of date.
    if (note && movesTitle(item, note) && !(last > note.at + CLOCKS_MS)) {
      const s = sources.find((x) => fileOf(item, namesOf(x)) === fileOf(item, note));
      return { id: s?.Id ?? null, runtimeTicks: note.runtime };
    }
    // Gelato lists the stream the point is from first, also before a file in the library, whose own point it is else.
    const s = sources.find((x) => movesTitle(item, namesOf(x)));
    // Jellyfin's word is not enough for a file that may be another film: its apps start such a file by themselves.
    return s && !isUnsure(item, s) ? { id: s.Id, runtimeTicks: fileRuntime(item, s) } : null;
  }
}
