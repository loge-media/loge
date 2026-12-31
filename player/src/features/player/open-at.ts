// A film Jellyfin only repacks (docs/player.md §2.7e). Its pieces are not where the list says, and Loge's server puts the
// list right for one place, the one in the address. For a place it jumps to a player believes the list again: WebKit always,
// hls.js when a piece is off by more than its length. So the stream is opened anew there.

const AT = /([?&]LogeAt=)[^&]*/;
/** WebKit begins to load 12 to 18 seconds before the place, so the list has to be right from there on. */
export const WEBKIT_LEAD = 20;

/** The server puts this stream's list right for the place in the address. */
export const saysWhere = (url: string): boolean => AT.test(url);

/** The same stream to start at this second; any other address stays as it is. */
export const streamAt = (url: string, seconds: number, lead = 0): string =>
  url.replace(AT, (_, name: string) => `${name}${Math.max(0, seconds).toFixed(3)}${lead ? `&LogeLead=${lead}` : ""}`);

/** What a `<video>` says of the seconds it has. */
export interface Ranges {
  readonly length: number;
  start: (i: number) => number;
  end: (i: number) => number;
}

/** It is loaded, in one stretch with where the film was: there the browser goes by the film's own time. */
export function isLoaded(buffered: Ranges, was: number, to: number): boolean {
  for (let i = 0; i < buffered.length; i++) {
    const [start, end] = [buffered.start(i), buffered.end(i)];
    if (start <= was + 0.5 && was <= end + 0.5 && start <= to && to <= end) return true;
  }
  return false;
}

/** As much of a `<video>` as it takes. */
export interface Film extends EventTarget {
  readonly currentTime: number;
  readonly readyState: number;
  readonly buffered: Ranges;
}

/** Where the film shall go instead: someone jumped while the stream for `at` was on its way. Null: nobody did. */
export function elsewhere(el: Film, at: number): number | null {
  const now = el.currentTime;
  // At its very beginning it is also when a browser forgot where it was told to go.
  return now >= 1 && Math.abs(now - at) >= 1 ? now : null;
}

/** So many seconds the film plays on without loading anything. */
export function ahead(el: Film): number {
  const now = el.currentTime;
  for (let i = 0; i < el.buffered.length; i++)
    if (el.buffered.start(i) <= now + 0.5 && now <= el.buffered.end(i)) return el.buffered.end(i) - now;
  return 0;
}

export interface Jumps {
  /** The stream is about to be opened at this second: the way there is no jump. */
  opens: (at: number) => void;
  stop: () => void;
}

/** Calls `reopen` for every jump to a place that is not loaded. `was` is where the film was before. */
export function watchJumps(el: Film, was: () => number, reopen: (to: number) => void): Jumps {
  let own: number | null = null;
  const onSeeking = () => {
    const to = el.currentTime;
    if (el.readyState === 0 || (own !== null && Math.abs(to - own) < 1) || isLoaded(el.buffered, was(), to)) return;
    reopen(to);
  };
  const onThere = () => {
    if (own !== null && Math.abs(el.currentTime - own) < 1) own = null;
  };
  el.addEventListener("seeking", onSeeking);
  el.addEventListener("playing", onThere);
  el.addEventListener("seeked", onThere);
  return {
    opens: (at) => {
      own = at;
    },
    stop: () => {
      el.removeEventListener("seeking", onSeeking);
      el.removeEventListener("playing", onThere);
      el.removeEventListener("seeked", onThere);
    },
  };
}
