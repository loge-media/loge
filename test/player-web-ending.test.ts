import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOver, reachedEnd, watchEnding } from "../player/src/features/player/ending.ts";

const facts = { time: 5390, length: 5400, pieces: true, lastPiece: false, waited: 0 };

describe("whether a film is over", () => {
  it("is over at the end of the list of pieces, even when more came behind it", () => {
    expect(isOver({ ...facts, time: 5399.6 })).toBe(false);
    expect(isOver({ ...facts, time: 5399.8 })).toBe(true);
    // the last seconds sent once more, as if they came after the end
    expect(isOver({ ...facts, time: 5402 })).toBe(true);
    // a file says so by itself
    expect(isOver({ ...facts, time: 5399.8, pieces: false })).toBe(false);
  });

  it("is over when the last piece is there and the film still stands", () => {
    expect(isOver({ ...facts, lastPiece: true, waited: 2_900 })).toBe(false);
    expect(isOver({ ...facts, lastPiece: true, waited: 3_000 })).toBe(true);
    expect(isOver({ ...facts, time: 100, lastPiece: true, waited: 60_000 })).toBe(false);
  });

  it("does not take a slow line for the end, except in the last seconds", () => {
    expect(isOver({ ...facts, waited: 60_000 })).toBe(false);
    expect(isOver({ ...facts, time: 5396, waited: 14_000 })).toBe(false);
    expect(isOver({ ...facts, time: 5396, waited: 15_000 })).toBe(true);
  });

  it("knows no end without a length, and none in a file that breaks off", () => {
    expect(isOver({ ...facts, length: 0, waited: 60_000 })).toBe(false);
    expect(reachedEnd(5380, 5400)).toBe(true);
    expect(reachedEnd(1200, 5400)).toBe(false);
    expect(reachedEnd(1200, 0)).toBe(true);
  });
});

class Film extends EventTarget {
  currentTime = 0;
  duration = Number.NaN;
  paused = true;
  say(type: string, at = this.currentTime) {
    this.currentTime = at;
    if (type === "playing") this.paused = false;
    if (type === "pause") this.paused = true;
    this.dispatchEvent(new Event(type));
  }
}

describe("watching for the end", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function watch(pieces = true, length = 5400) {
    const film = new Film();
    const said: string[] = [];
    const watching = watchEnding(film, {
      length,
      pieces,
      soon: () => said.push("soon"),
      over: () => said.push("over"),
    });
    return { film, said, watching };
  }

  it("says once that it is near, and once that it is over", () => {
    const { film, said } = watch(false);
    film.say("playing", 5000);
    film.say("timeupdate", 5300);
    expect(said).toEqual([]);
    film.say("timeupdate", 5345);
    film.say("timeupdate", 5346);
    expect(said).toEqual(["soon"]);
    film.say("ended", 5400);
    film.say("ended", 5400);
    expect(said).toEqual(["soon", "over"]);
  });

  it("ends a film whose sound stops before its picture", () => {
    const { film, said, watching } = watch();
    film.say("playing", 5380);
    watching.lastPiece();
    film.say("timeupdate", 5387);
    film.say("waiting");
    vi.advanceTimersByTime(1_000);
    // hls.js tries to push it on
    film.say("seeking", 5387.1);
    film.say("timeupdate");
    film.say("waiting");
    expect(said).toEqual(["soon"]);
    vi.advanceTimersByTime(4_000);
    expect(said).toEqual(["soon", "over"]);
  });

  it("goes on when the last piece only comes late", () => {
    const { film, said, watching } = watch();
    film.say("playing", 5390);
    film.say("waiting", 5397);
    vi.advanceTimersByTime(12_000);
    watching.lastPiece();
    film.say("playing");
    film.say("timeupdate", 5398);
    vi.advanceTimersByTime(20_000);
    expect(said).toEqual(["soon"]);
  });

  it("waits after a jump back, for the server may still have to make what is there", () => {
    const { film, said, watching } = watch();
    film.say("playing", 5390);
    watching.lastPiece();
    film.say("seeking", 5360);
    film.say("waiting");
    vi.advanceTimersByTime(60_000);
    expect(said).not.toContain("over");
  });

  it("leaves a film alone that is paused at its end, or has never run", () => {
    const { film, said } = watch();
    film.say("waiting", 5398);
    vi.advanceTimersByTime(20_000);
    film.say("playing");
    film.say("waiting");
    film.say("pause");
    vi.advanceTimersByTime(20_000);
    expect(said).not.toContain("over");
  });

  it("says nothing any more once the stream is closed", () => {
    const { film, said, watching } = watch();
    film.say("playing", 5398);
    film.say("waiting");
    watching.stop();
    vi.advanceTimersByTime(20_000);
    film.say("ended", 5400);
    expect(said).toEqual([]);
  });
});
