// A film that is only repacked is opened anew where the browser would believe a list that is wrong (docs/player.md §2.7e).
import { describe, expect, it } from "vitest";
import {
  ahead,
  elsewhere,
  isLoaded,
  type Ranges,
  saysWhere,
  streamAt,
  watchJumps,
} from "../player/src/features/player/open-at.ts";

const ranges = (...r: [number, number][]): Ranges => ({
  length: r.length,
  start: (i) => r[i]?.[0] ?? 0,
  end: (i) => r[i]?.[1] ?? 0,
});

describe("the address of a stream", () => {
  const url = "/jf/videos/1/master.m3u8?PlaySessionId=a%20b&LogeAt=0&Tag=x";
  it("says where it is opened, and nothing else changes", () => {
    expect(streamAt(url, 250.12345)).toBe("/jf/videos/1/master.m3u8?PlaySessionId=a%20b&LogeAt=250.123&Tag=x");
    expect(streamAt(streamAt(url, 5), 7, 20)).toBe(
      "/jf/videos/1/master.m3u8?PlaySessionId=a%20b&LogeAt=7.000&LogeLead=20&Tag=x",
    );
  });
  it("stays as it is without a place in it", () => {
    for (const other of ["/jf/Videos/1/stream.mp4?static=true", "/jf/videos/1/master.m3u8?LogeAtX=1"]) {
      expect(saysWhere(other)).toBe(false);
      expect(streamAt(other, 9)).toBe(other);
    }
  });
});

it("loaded is only what hangs together with where the film was", () => {
  const all = ranges([0, 40], [300, 330]);
  expect(isLoaded(all, 20, 35)).toBe(true);
  expect(isLoaded(all, 20, 45)).toBe(false);
  // loaded with another clock, before the jump before this one
  expect(isLoaded(all, 20, 310)).toBe(false);
});

it("someone jumped while it loaded: then it goes there", () => {
  const at = (currentTime: number) =>
    Object.assign(new EventTarget(), { currentTime, readyState: 1, buffered: ranges() });
  expect(elsewhere(at(300), 300.4)).toBeNull();
  expect(elsewhere(at(290), 300)).toBe(290);
  // a browser that forgot where it was told to go is not sent to the beginning, again and again
  expect(elsewhere(at(0), 300)).toBeNull();
});

it("how long the film goes on by itself", () => {
  const film = (currentTime: number, ...r: [number, number][]) =>
    Object.assign(new EventTarget(), { currentTime, readyState: 4, buffered: ranges(...r) });
  expect(ahead(film(20, [0, 5], [10, 32]))).toBe(12);
  expect(ahead(film(40, [0, 5], [10, 32]))).toBe(0);
  expect(ahead(film(0))).toBe(0);
});

describe("a jump", () => {
  function film() {
    const el = Object.assign(new EventTarget(), { currentTime: 0, readyState: 4, buffered: ranges([0, 40]) });
    const opened: number[] = [];
    let was = 0;
    const jumps = watchJumps(
      el,
      () => was,
      (to) => {
        opened.push(to);
        was = to;
        jumps.opens(to);
        el.buffered = ranges();
      },
    );
    const go = (to: number) => {
      el.currentTime = to;
      el.dispatchEvent(new Event("seeking"));
    };
    return { el, opened, jumps, go, there: () => el.dispatchEvent(new Event("seeked")) };
  }

  it("opens the stream anew only where nothing is loaded", () => {
    const f = film();
    f.go(30);
    expect(f.opened).toEqual([]);
    f.go(300);
    expect(f.opened).toEqual([300]);
  });

  it("the player's own way to the place is none", () => {
    const f = film();
    f.go(300);
    f.go(300.02);
    expect(f.opened).toEqual([300]);
    f.there();
    // back to where it was opened, long after
    f.go(100);
    f.there();
    f.go(300);
    expect(f.opened).toEqual([300, 100, 300]);
  });

  it("another one on the way there counts, and none when the stream is gone", () => {
    const f = film();
    f.go(300);
    f.go(310);
    expect(f.opened).toEqual([300, 310]);
    f.el.readyState = 0;
    f.go(20);
    f.el.readyState = 4;
    f.jumps.stop();
    f.go(500);
    expect(f.opened).toEqual([300, 310]);
  });
});
