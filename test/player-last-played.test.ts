// Which version a resume point belongs to (src/player/last-played.ts). The sources are as Jellyfin 12.2 with Gelato
// 0.26.27 lists them: the first stream has the title's id, and its ETag names the file.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DtoSchema, type MediaSource, MediaSourceSchema, toVersions } from "../src/player/jellyfin-map.ts";
import { LastPlayed } from "../src/player/last-played.ts";
import { hex } from "./fakes/jellyfin.ts";

const FILM = hex(1);
const [A, B, D] = [hex(0xa), hex(0xb), hex(0xd)];
const MIN = 600_000_000;
const START = Date.parse("2026-12-25T10:00:00Z");

const source = (id: string, tag: string, min = 101): MediaSource =>
  MediaSourceSchema.parse({
    Id: id,
    ETag: tag,
    Name: "🚀 FHD\n🎬 Harbor (2003)",
    Protocol: "File",
    RunTimeTicks: min * MIN,
  });
const film = (sources: MediaSource[], playedAt = START, over: Record<string, unknown> = {}) =>
  DtoSchema.parse({
    ...{ Id: FILM, Type: "Movie", Name: "Harbor", ProductionYear: 2003 },
    ...{ LocationType: "Remote", RunTimeTicks: 101 * MIN, MediaSources: sources },
    UserData: { PlaybackPositionTicks: 30 * MIN, LastPlayedDate: new Date(playedAt).toISOString() },
    ...over,
  });

function store(dir = mkdtempSync(join(tmpdir(), "loge-last-played-"))) {
  const clock = { now: START };
  const errors: string[] = [];
  return {
    dir,
    clock,
    errors,
    last: new LastPlayed(
      dir,
      () => clock.now,
      (e) => errors.push(e),
    ),
  };
}

describe("the version played last", () => {
  it("is found again when the title's id went to another file, also after a restart", () => {
    const s = store();
    s.last.opened("p1", source(FILM, A, 104));
    s.last.reported("u", FILM, "p1", "start");
    s.last.reported("u", FILM, "p1", "stop");
    const before = film([source(FILM, A, 104), source(B, B)]);
    expect(s.last.of("u", before)).toEqual({ id: FILM, runtimeTicks: 104 * MIN });
    // a new stream is listed first and has the title's id now
    const after = film([source(FILM, D), source(A, A, 104), source(B, B)]);
    expect(store(s.dir).last.of("u", after)).toEqual({ id: A, runtimeTicks: 104 * MIN });
    // the file is gone: none of the others is it, but its length is still known
    expect(s.last.of("u", film([source(FILM, D), source(B, B)]))).toEqual({ id: null, runtimeTicks: 104 * MIN });
    // somebody else has not played it; without a resume point there is nothing to resume
    expect(s.last.of("v", after)?.id).toBe(FILM);
    expect(s.last.of("u", film([source(FILM, A)], START, { UserData: { PlaybackPositionTicks: 0 } }))).toBeNull();
    // ids, a length and a time, nothing else
    expect(readFileSync(join(s.dir, "last-played.json"), "utf8")).not.toContain("Harbor");
  });

  it("believes Jellyfin when the title was played somewhere else later", () => {
    const s = store();
    s.last.opened("p1", source(FILM, A));
    s.last.reported("u", FILM, "p1", "stop");
    // Gelato lists the version of the resume point first
    const item = film([source(B, B, 122), source(FILM, A)], START + 3600_000);
    expect(s.last.of("u", item)).toEqual({ id: B, runtimeTicks: 122 * MIN });
  });

  it("counts every version of a title that only has streams, also without an ETag", () => {
    const s = store();
    s.last.opened("p1", source(B, ""));
    s.last.reported("u", FILM, "p1", "stop");
    expect(s.last.of("u", film([source(FILM, ""), source(B, "")]))?.id).toBe(B);
  });

  it("takes a file that may be another film only when it was picked here", () => {
    const s = store();
    const other = { ...source(FILM, A, 122), Name: "🚀 FHD\n🎬 Harbor Lights \n🔎 Found by title: Harbor" };
    const item = film([other, source(B, B)]);
    expect(toVersions(item)[0]?.unsure).toBe(true);
    expect(s.last.of("u", item)).toBeNull();
    s.last.opened("p1", other);
    s.last.reported("u", FILM, "p1", "stop");
    expect(s.last.of("u", item)).toEqual({ id: FILM, runtimeTicks: 122 * MIN });
  });

  describe("with files in the library", () => {
    const LOCAL = { LocationType: "FileSystem" };
    const HOUR = 3600_000;
    // a library file's ETag is a checksum
    const main = source(FILM, "f".repeat(32), 100);
    const second = source(B, "e".repeat(32), 45);
    const played = (...files: MediaSource[]) => {
      const s = store();
      for (const f of files) {
        s.last.opened("p1", f);
        s.last.reported("u", FILM, "p1", "stop");
      }
      return (sources: MediaSource[], playedAt = START) => s.last.of("u", film(sources, playedAt, LOCAL));
    };

    it("is the one with the title's id: Jellyfin keeps a position for each file, and the title shows that one's", () => {
      const it = { id: FILM, runtimeTicks: 100 * MIN };
      expect(played(main)([main, second])).toEqual(it);
      expect(played(main, second)([main, second])).toEqual(it);
      expect(played(main, second)([second, main])).toEqual(it);
      expect(played(second)([main, second], START + HOUR)).toEqual(it);
      expect(played()([main, second])).toEqual(it);
      // the checksum changes with the file
      expect(played(main)([source(FILM, "d".repeat(32), 100), second])?.id).toBe(FILM);
    });

    it("can be a stream listed next to them: Gelato copies its position to the title", () => {
      const stream = source(D, D, 122);
      const it = { id: D, runtimeTicks: 122 * MIN };
      expect(played(main, stream)([stream, main, second])).toEqual(it);
      expect(played(main, stream)([main, second])).toEqual({ ...it, id: null }); // it is gone
      // nobody noted it, or a second file was played since: Gelato lists it first while the position is its
      expect(played()([stream, main, second])).toEqual(it);
      expect(played(stream, second)([stream, main, second])).toEqual(it);
      expect(played(stream)([main, second, stream], START + HOUR)?.id).toBe(FILM);
    });
  });

  it("starts over with a broken file", () => {
    const s = store();
    writeFileSync(join(s.dir, "last-played.json"), "{");
    expect(s.last.of("u", film([source(FILM, A)]))?.id).toBe(FILM);
    s.last.opened("p1", source(B, B));
    s.last.reported("u", FILM, "p1", "stop");
    expect(store(s.dir).last.of("u", film([source(FILM, A), source(B, B)]))?.id).toBe(B);
    expect(s.errors).toEqual([]);
  });
});

describe("the notes", () => {
  const note = (tag: string) => ({ id: FILM, tag, runtime: null, at: START });
  const write = (dir: string, notes: Record<string, unknown>) =>
    writeFileSync(join(dir, "last-played.json"), JSON.stringify({ version: 1, notes }));
  const kept = (dir: string) => JSON.parse(readFileSync(join(dir, "last-played.json"), "utf8")).notes;

  it("lose only the broken one", () => {
    const s = store();
    write(s.dir, { [`v:${FILM}`]: { id: FILM, tag: 5 }, [`w:${FILM}`]: null, [`u:${FILM}`]: note(B) });
    const item = film([source(FILM, A), source(B, B)]);
    expect(s.last.of("u", item)?.id).toBe(B);
    expect(s.last.of("v", item)?.id).toBe(FILM);
    s.last.opened("p1", source(B, B));
    s.last.reported("v", FILM, "p1", "stop");
    expect(Object.keys(kept(s.dir))).toEqual([`u:${FILM}`, `v:${FILM}`]);
  });

  it("are 5,000 at most, and the ones played longest ago go", () => {
    const s = store();
    write(s.dir, Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`u:${hex(0x1000 + i)}`, note(A)])));
    const play = (id: string) => {
      s.last.opened("p1", source(B, B));
      s.last.reported("u", id, "p1", "stop");
    };
    play(hex(0x1000)); // the oldest, played again
    play(FILM);
    const keys = Object.keys(kept(s.dir));
    expect(keys).toHaveLength(5_000);
    expect(keys).not.toContain(`u:${hex(0x1001)}`);
    expect(keys.slice(-2)).toEqual([`u:${hex(0x1000)}`, `u:${FILM}`]);
  });
});

describe("a file's length", () => {
  const length = (s: MediaSource, over = {}) => toVersions(film([s], START, over))[0]?.runtimeTicks;
  it("is unknown while a stream still has the title's", () => {
    expect(length(source(B, B, 101))).toBeNull();
    expect(length(source(B, B, 122))).toBe(122 * MIN);
    expect(length(source(B, B, 101), { LocationType: "FileSystem" })).toBe(101 * MIN);
  });
  it("is read from the stream's name when the add-on says it", () => {
    const named = { ...source(B, B, 101), Name: "🚀 FHD\n🎬 Harbor (2003) \n⏱️ 1h:41m:13s 📦 5 GB" };
    expect(length(named)).toBe((3600 + 41 * 60 + 13) * 10_000_000);
  });
});
