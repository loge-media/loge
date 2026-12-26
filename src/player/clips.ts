// Versions a debrid service does not have yet (docs/player.md §2.7j). It then sends a clip of a few seconds in place of the
// film, and starts to fetch that. Gelato measures the clip and keeps what it found for good: Jellyfin still says "8 seconds"
// when the film has long been there (tried with 12.2 and Gelato 0.26.27). So the player looks at how big the file is now,
// and when it is the film, has the controller make Jellyfin forget the clip, which takes an administrator's rights.
import type { Context } from "hono";
import { asUser } from "./as-user.ts";
import type { Clip } from "./contracts.ts";
import { addressFor } from "./household.ts";
import { plainId } from "./jellyfin.ts";
import { type Dto, DtoSchema, type MediaSource, sourceOrigin } from "./jellyfin-map.ts";
import { isPlaceholder } from "./runtime.ts";
import type { AppEnv, Services } from "./services.ts";
import { parseStreamName, sameFile } from "./stream-names.ts";

/** The controller asks again right after each answer; after this long without a question there is none that would help. */
const LISTENS_MS = 90_000;
/** Jellyfin answers in well under a second. */
const FORGET_MS = 15_000;
const HEX = /^[0-9a-f]{32}$/;

/** What the controller is to make Jellyfin forget. */
export class ClipsToForget {
  readonly #open = new Map<string, Clip & { done: (ok: boolean) => void; over: Promise<boolean> }>();
  readonly #waiting = new Set<() => void>();
  readonly #now: () => number;
  readonly #patience: number;
  #asked = Number.NEGATIVE_INFINITY;

  constructor(now: () => number, patience = FORGET_MS) {
    this.#now = now;
    this.#patience = patience;
  }

  /** Whether Jellyfin has forgotten it. */
  forget(clip: Clip): Promise<boolean> {
    const same = this.#open.get(clip.rowId);
    if (same) return same.over;
    if (!this.#waiting.size && this.#now() - this.#asked > LISTENS_MS) return Promise.resolve(false);
    let done = (_ok: boolean) => {};
    const over = new Promise<boolean>((r) => {
      const late = setTimeout(() => done(false), this.#patience);
      done = (ok) => {
        clearTimeout(late);
        this.#open.delete(clip.rowId);
        r(ok);
      };
    });
    this.#open.set(clip.rowId, { ...clip, done: (ok) => done(ok), over });
    for (const wake of [...this.#waiting]) wake();
    return over;
  }

  /** The controller asks what there is to do, and waits for it for so long. */
  async next(ms: number, gone: AbortSignal): Promise<Clip[]> {
    if (!this.#open.size && ms > 0 && !gone.aborted)
      await new Promise<void>((r) => {
        const wake = () => {
          clearTimeout(t);
          gone.removeEventListener("abort", wake);
          this.#waiting.delete(wake);
          r();
        };
        const t = setTimeout(wake, ms);
        gone.addEventListener("abort", wake, { once: true });
        this.#waiting.add(wake);
      });
    this.#asked = this.#now();
    return [...this.#open.values()].map(({ itemId, rowId }) => ({ itemId, rowId }));
  }

  answer(rowId: string, ok: boolean): void {
    this.#open.get(rowId)?.done(ok);
  }
}

/** Why a version is not played or loaded: the service does not have it yet. */
export type NoFilm = "not-ready";

/** The source has this long to say how big its file is. Somebody waits for the film. */
const LOOK_MS = 10_000;

/** Bits/s no clip has. For one whose own rate is not known. */
const ODD_RATE = 100_000_000;

/** Whether so many bytes are far more than the clip Jellyfin knows. */
export const isMoreThan = (bytes: number, clip: Pick<MediaSource, "Bitrate" | "RunTimeTicks">): boolean =>
  bytes * 8 > (clip.Bitrate ? 4 * clip.Bitrate : ODD_RATE) * ((clip.RunTimeTicks ?? 0) / 10_000_000);

/** Whether so many bytes are far too few for the film Jellyfin once saw there. */
export const isLessThan = (bytes: number, film: Pick<MediaSource, "Bitrate" | "RunTimeTicks">): boolean =>
  !!film.Bitrate && !!film.RunTimeTicks && bytes * 8 < 0.1 * film.Bitrate * (film.RunTimeTicks / 10_000_000);

/** Whether the stream's name says that the service does not have the file. It can be an hour old. */
export const isMarked = (src: MediaSource): boolean => parseStreamName(src.Name).ready === false;

/**
 * The version `src` if it is the film, else why not. For one Jellyfin remembers as a clip that asks its source, once; if
 * the film is there by now, `again` gets it anew from a Jellyfin that has forgotten the clip. The other way round, Jellyfin
 * may remember a film the service has thrown away since: then the stream's name says that it is not ready.
 */
export async function filmOf(
  s: Services,
  c: Context<AppEnv>,
  item: Dto,
  src: MediaSource,
  again: (sourceId: string) => Promise<MediaSource | undefined>,
): Promise<MediaSource | NoFilm> {
  const clip = (x: MediaSource) => isPlaceholder(x.RunTimeTicks, item.RunTimeTicks, item.Type);
  // a file of the user's own is what they made it
  if (sourceOrigin(item, src) === "local" || (!clip(src) && !isMarked(src))) return src;
  const session = c.get("session");
  const itemId = plainId(item.Id);
  const bytes = await s.downloads
    .originalSize(session, addressFor(c, session.userId), itemId, plainId(src.Id), "mp4", LOOK_MS)
    .catch(() => null);
  if (!clip(src)) return bytes !== null && isLessThan(bytes, src) ? "not-ready" : src;
  if (bytes === null || !isMoreThan(bytes, src)) return "not-ready";
  const rowId = plainId(src.ETag ?? "");
  // the title itself is never what is to be forgotten
  if (!HEX.test(rowId) || rowId === itemId || !(await s.clips.forget({ itemId, rowId }))) return "not-ready";
  // looked at, the title gets its list of versions back
  const fresh = DtoSchema.parse(await asUser(s, c).get(`/Items/${itemId}`, { Fields: "MediaSources" }, 30_000));
  const list = fresh.MediaSources ?? [];
  const next = list.find((x) => plainId(x.Id) === plainId(src.Id)) ?? sameFile(src.Name, list);
  const now = next && (await again(next.Id));
  s.logger.info("clip.forgotten", { detail: now && !clip(now) ? "film" : "still a clip" });
  return now && !clip(now) ? now : "not-ready";
}
