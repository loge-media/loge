// When a film is over (docs/player.md §2.7l). The browser says `ended` for a file; for a stream the server converts it
// often never does. Without React and without the page's own state, for Loge's apps have a watch page of their own.

/** The last seconds: whatever hangs here is not worth a word. */
export const LAST_SECONDS = 5;
/** So long before the end the page gets ready for what comes after it. */
const SOON_SECONDS = 60;
/** Nothing more is on its way, and the film stands still for this long. */
const NOTHING_MORE_MS = 3000;
/** The film stands still in its last seconds for this long. A slow server may still send them, so not too soon. */
const STUCK_MS = 15_000;

export interface EndFacts {
  /** where the film is, and how long it is, in seconds */
  time: number;
  length: number;
  /** The server converts it or puts it into pieces. Its list of them is as long as the file says it is. */
  pieces: boolean;
  /** The list's last piece has come since the last jump, so nothing more will. */
  lastPiece: boolean;
  /** how long the film has been waiting, in ms */
  waited: number;
}

/**
 * Whether the film is over without the browser saying so. In two cases Jellyfin's list of pieces goes on after the last
 * picture or the last sound, and the browser waits there for something that does not exist:
 * - One track is shorter than the file. The last pieces have only picture or only sound.
 * - The encoder is done before the list is. Asked for the piece it never made, Jellyfin starts the encoder once more and
 *   sends the last seconds again, as if they came after the end.
 */
export function isOver({ time, length, pieces, lastPiece, waited }: EndFacts): boolean {
  if (!(length > 0)) return false;
  const rest = length - time;
  if (pieces && rest < 0.3) return true;
  if (lastPiece && rest < SOON_SECONDS) return waited >= NOTHING_MORE_MS;
  return rest < LAST_SECONDS && waited >= STUCK_MS;
}

/** `ended` of a file that breaks off long before its length is no end: a download cut short, a source that went away. */
export const reachedEnd = (time: number, length: number): boolean => !(length > 0) || time >= length * 0.9;

/** As much of a `<video>` as it takes. */
export interface Film extends EventTarget {
  readonly currentTime: number;
  readonly duration: number;
  readonly paused: boolean;
}

export interface Ending {
  /** hls.js has put the last piece of its list into the film */
  lastPiece: () => void;
  stop: () => void;
}

/**
 * Watches one opened stream. `soon` is called once, a minute before the end at the latest, `over` once at the end; then
 * it is done. `length` in seconds as the server has it, 0 when it is not known.
 */
export function watchEnding(
  el: Film,
  { length, pieces, soon, over }: { length: number; pieces: boolean; soon: () => void; over: () => void },
): Ending {
  let lastPiece = false;
  /** It has run since it was opened: before that there is no end to wait for. */
  let ran = false;
  let since = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let near = false;
  let done = false;

  const long = () => length || (Number.isFinite(el.duration) ? el.duration : 0);
  const finish = () => {
    if (done) return;
    if (!near) soon();
    stop();
    over();
  };
  const check = () => {
    const waited = since ? Date.now() - since : 0;
    if (ran && !el.paused && isOver({ time: el.currentTime, length: long(), pieces, lastPiece, waited })) finish();
  };
  const moves = () => {
    since = 0;
    clearInterval(timer);
  };
  const waits = () => {
    if (since) return;
    since = Date.now();
    timer = setInterval(check, 500);
  };
  let last = el.currentTime;
  const onTime = () => {
    if (el.currentTime !== last && !el.paused) moves();
    last = el.currentTime;
    if (!near && ran && long() - el.currentTime < SOON_SECONDS) {
      near = true;
      soon();
    }
    check();
  };
  const onPlaying = () => {
    ran = true;
    moves();
  };
  // Not `lastPiece` of before the jump: what is missing there may still have to come.
  const onSeeking = () => {
    // hls.js nudges a film that stands still by a little
    if (Math.abs(el.currentTime - last) < 1) return;
    lastPiece = false;
    if (since) since = Date.now();
  };
  const onEnded = () => {
    if (reachedEnd(el.currentTime, long())) finish();
  };
  const events = {
    timeupdate: onTime,
    playing: onPlaying,
    waiting: waits,
    pause: moves,
    seeking: onSeeking,
    ended: onEnded,
  };
  function stop() {
    done = true;
    moves();
    for (const [name, on] of Object.entries(events)) el.removeEventListener(name, on);
  }
  for (const [name, on] of Object.entries(events)) el.addEventListener(name, on);
  return {
    lastPiece: () => {
      lastPiece = true;
    },
    stop,
  };
}
