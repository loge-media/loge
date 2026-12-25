import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config.ts";
import type { Ctx } from "../src/ctx.ts";
import { decide, LOOK, LOW, type Look, parseLook, StreamSpace } from "../src/stream-space.ts";
import { transcoding } from "../src/wire/jellyfin.ts";

const GB = 2 ** 30;
const TOTAL = 40 * GB;

/** What the look prints for a conversion that wrote `newest` segments of 6 s and whose viewer got as far as `seen`. */
const look = (free: number, o: { newest: number; seen?: number; state?: string; start?: number; pid?: number }) =>
  [
    `P ${o.pid ?? 7} ${o.state ?? "S"} 6 ${o.start ?? 0} /cache/transcodes/abc%d.ts`,
    ...Array.from({ length: o.newest + 1 }, (_, i) => {
      const read = o.seen !== undefined && i <= o.seen ? 1000 + i + 0.5 : 100 + i;
      return `F ${read} ${100 + i} ${i}`;
    }),
    `D ${TOTAL} ${free}`,
    "",
  ].join("\n");

describe("how far a conversion is ahead of its viewer", () => {
  it("counts from the segment that was read last", () => {
    expect(parseLook(look(9 * GB, { newest: 100, seen: 40 }))).toEqual({
      total: TOTAL,
      free: 9 * GB,
      conversions: [{ pid: 7, held: false, ahead: 360, writing: "/cache/transcodes/abc100.ts" }],
    });
  });

  it("counts from where the conversion started after a jump, not from what was watched before it", () => {
    const out = ["P 7 S 6 200 /cache/abc%d.ts", "F 50.5 10 30", "F 90 90 200", "F 95 95 260", `D ${TOTAL} 1`].join(
      "\n",
    );
    expect(parseLook(out).conversions[0]?.ahead).toBe(360);
  });

  it("does not know it while nothing was read (or the disk keeps no access times), and then leaves it alone", () => {
    const l = parseLook(look(1 * GB, { newest: 100 }));
    expect(l.conversions).toEqual([{ pid: 7, held: false, writing: "/cache/transcodes/abc100.ts" }]);
    expect(decide(l)).toEqual({ hold: [], end: [] });
  });
});

describe("which conversions wait", () => {
  const pids = (l: Look) => {
    const { hold, end } = decide(l);
    return { hold: hold.map((c) => c.pid), end: end.map((c) => c.pid) };
  };
  const at = (free: number, ahead: number | undefined, held = false) =>
    pids({ total: TOTAL, free, conversions: [{ pid: 7, held, ahead }] });

  it("holds one back only when the disk is short of room and the viewer is far behind", () => {
    expect(at(LOW - 1, 600)).toEqual({ hold: [7], end: [] });
    expect(at(LOW + 1, 600)).toEqual({ hold: [], end: [] });
    expect(at(LOW - 1, 200)).toEqual({ hold: [], end: [] });
  });

  it("ends it before the viewer gets there, however full the disk is", () => {
    expect(at(0, 100, true)).toEqual({ hold: [], end: [7] });
    expect(at(0, undefined, true)).toEqual({ hold: [], end: [7] });
    expect(at(LOW - 1, 200, true)).toEqual({ hold: [], end: [] });
  });

  it("ends it when there is room again, but not at the first free byte", () => {
    expect(at(LOW + 1, 600, true)).toEqual({ hold: [], end: [] });
    expect(at(LOW + 2 * GB, 600, true)).toEqual({ hold: [], end: [7] });
  });

  it("decides for two devices one by one", () => {
    const conversions = [
      { pid: 7, held: false, ahead: 900 },
      { pid: 8, held: false, ahead: 20 },
    ];
    expect(pids({ total: TOTAL, free: 1 * GB, conversions })).toEqual({ hold: [7], end: [] });
  });
});

describe("the look into Jellyfin's container", () => {
  it.runIf(process.platform === "linux")("reads a real process and its segments", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-space-"));
    const cache = join(dir, "a folder");
    mkdirSync(cache);
    const file = (n: string, read: number, written: number) => {
      writeFileSync(join(cache, n), "");
      utimesSync(join(cache, n), read, written);
    };
    file("abc0.ts", 2000, 1000);
    file("abc1.ts", 2001, 1001);
    file("abc50.ts", 1002, 1002);
    file("abc-1.mp4", 1000, 1000); // the header of fMP4 segments
    file("abc.m3u8", 3000, 1000);
    file("other9.ts", 1000, 5000);
    const args = ["-hls_time", "6", "-start_number", "0", "-hls_segment_filename", `${cache}/abc%d.ts`];
    const p = spawn("sh", ["-c", "read x", "ffmpeg", ...args], { stdio: ["pipe", "ignore", "ignore"] });
    try {
      await vi.waitFor(() => {
        const l = parseLook(execFileSync("sh", ["-c", LOOK], { encoding: "utf8" }));
        expect(l.conversions).toContainEqual({
          pid: p.pid,
          held: false,
          ahead: 49 * 6,
          writing: join(cache, "abc50.ts"),
        });
        expect(l.free).toBeGreaterThan(0);
        expect(l.total).toBeGreaterThan(l.free);
      });
    } finally {
      p.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the watch", () => {
  const setup = (out: () => string, o: { total?: number; free?: number; adopt?: object; running?: boolean } = {}) => {
    const done: string[] = [];
    const docker = {
      inspect: async () => ({ Id: "jf", State: { Running: o.running ?? true } }) as never,
      exec: vi.fn(async (_id: string, cmd: string[]) => {
        if (cmd[2]?.startsWith("kill -KILL")) done.push(`end ${cmd[4]} without ${cmd[5]}`);
        else if (cmd[2]?.startsWith("kill")) done.push(cmd[2]);
        return { code: 0, output: cmd[2] === LOOK ? out() : "" };
      }),
    };
    const disk = { total: o.total ?? TOTAL, free: o.free ?? 20 * GB };
    const log = vi.fn();
    const space = new StreamSpace(
      docker,
      () => ({ adopt: o.adopt ?? {} }) as unknown as Config,
      () => disk,
      log,
    );
    return { space, done, disk, log, docker };
  };

  it("does not ask the container every time while there is room", async () => {
    const { space, docker, disk } = setup(() => look(20 * GB, { newest: 100, seen: 1 }));
    for (let t = 0; t < 60_000; t += 10_000) await space.turn(t);
    expect(docker.exec).toHaveBeenCalledTimes(1);
    disk.free = 4 * GB;
    await space.turn(70_000);
    expect(docker.exec).toHaveBeenCalledTimes(2);
  });

  it("asks every time when Loge's folder is on another disk than Jellyfin's cache", async () => {
    const { space, docker } = setup(() => look(20 * GB, { newest: 100, seen: 1 }), { total: 99 * GB });
    for (let t = 0; t < 30_000; t += 10_000) await space.turn(t);
    expect(docker.exec).toHaveBeenCalledTimes(3);
  });

  it("holds back, says so once, and leaves nothing held when Loge ends", async () => {
    let state = "S";
    const { space, done, log } = setup(() => look(4 * GB, { newest: 100, seen: 1, state }), { free: 4 * GB });
    await space.turn(0);
    state = "T";
    await space.turn(10_000);
    expect(done).toEqual(["kill -STOP 7"]);
    expect(log).toHaveBeenCalledTimes(1);
    await space.release();
    expect(done).toEqual(["kill -STOP 7", "end 7 without /cache/transcodes/abc100.ts"]);
  });

  it("finds at its first turn what an earlier Loge left behind, whatever the disk says now", async () => {
    const { space, done } = setup(() => look(20 * GB, { newest: 100, seen: 1, state: "T" }));
    await space.turn(0);
    expect(done).toEqual(["end 7 without /cache/transcodes/abc100.ts"]);
  });

  it("leaves an adopted Jellyfin alone, and one that is stopped", async () => {
    const out = () => look(1 * GB, { newest: 100, seen: 1 });
    const theirs = setup(out, { adopt: { jellyfin: { url: "http://192.168.1.10:8096" } } });
    await theirs.space.turn(0);
    expect(theirs.docker.exec).not.toHaveBeenCalled();
    const stopped = setup(out, { running: false });
    await stopped.space.turn(0);
    expect(stopped.docker.exec).not.toHaveBeenCalled();
  });
});

describe("Jellyfin's own switches", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const jellyfin = () => {
    const box = {
      id: "server-1",
      encoding: {
        HardwareAccelerationType: "none",
        EnableThrottling: false,
        ThrottleDelaySeconds: 180,
        EnableSegmentDeletion: false,
        SegmentKeepSeconds: 720,
      } as Record<string, unknown>,
      writes: 0,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        if (path === "/System/Info/Public") return Response.json({ Id: box.id });
        if (path === "/System/Configuration/encoding" && init?.method !== "POST" && !init?.body)
          return Response.json(box.encoding);
        if (path === "/System/Configuration/encoding") {
          box.encoding = JSON.parse(String(init?.body));
          box.writes++;
          return new Response(null, { status: 204 });
        }
        return Response.json([]);
      }),
    );
    const kept = new Map<string, unknown>();
    const ctx = {
      url: () => "http://jellyfin:8096",
      config: { hardware: { transcode: "none" }, admin: { user: "admin" } },
      secrets: { has: () => true, get: () => "key", set: () => {}, servicePassword: () => "pw" },
      store: { get: (k: string) => kept.get(k), set: (k: string, v: unknown) => kept.set(k, v) },
      log: () => {},
    } as unknown as Ctx;
    return { box, ctx };
  };

  it("switches them on, for an install from before as well, and changes nothing the second time", async () => {
    const { box, ctx } = jellyfin();
    expect((await transcoding(ctx)).status).toBe("done");
    expect(box.encoding).toMatchObject({
      EnableThrottling: true,
      ThrottleDelaySeconds: 180,
      EnableSegmentDeletion: true,
      SegmentKeepSeconds: 720,
    });
    expect((await transcoding(ctx)).status).toBe("ok");
    expect(box.writes).toBe(1);
  });

  it("leaves what the user changes in Jellyfin afterwards, and times of their own", async () => {
    const { box, ctx } = jellyfin();
    box.encoding.SegmentKeepSeconds = 3600;
    await transcoding(ctx);
    expect(box.encoding.SegmentKeepSeconds).toBe(3600);
    box.encoding.EnableSegmentDeletion = false;
    expect((await transcoding(ctx)).status).toBe("ok");
    expect(box.encoding.EnableSegmentDeletion).toBe(false);
  });

  it("starts again with a new Jellyfin", async () => {
    const { box, ctx } = jellyfin();
    await transcoding(ctx);
    box.id = "server-2";
    box.encoding.EnableThrottling = false;
    box.encoding.EnableSegmentDeletion = false;
    await transcoding(ctx);
    expect(box.encoding).toMatchObject({ EnableThrottling: true, EnableSegmentDeletion: true });
  });
});
