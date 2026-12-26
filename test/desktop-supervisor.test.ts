// The processes of Loge Desktop, with small Node programs in place of Jellyfin and AIOStreams.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listensOn, peerUser, startedAt } from "../src/desktop/proc.ts";
import { type ServiceSpec, Supervisor } from "../src/desktop/supervisor.ts";

const open: Supervisor[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.stopAll()));
});
const port = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
const alive = (pid: number | undefined) => {
  try {
    process.kill(pid ?? -1, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (fn: () => boolean, ms = 8000) => {
  for (const end = Date.now() + ms; !fn(); ) {
    if (Date.now() > end) throw new Error(`timed out: ${fn}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

const SERVE = `require("node:http").createServer((q, r) => r.end("Healthy")).listen(process.env.PORT, "127.0.0.1");`;
async function setup(
  code = SERVE,
  spec: Partial<ServiceSpec> = {},
  dir = mkdtempSync(join(tmpdir(), "loge-sup-")),
  brokenMs?: number,
) {
  const p = await port();
  const log: string[] = [];
  const s = new Supervisor({
    logDir: join(dir, "logs"),
    pidDir: join(dir, "run"),
    log: (m) => log.push(m),
    backoffMs: 10,
    ...(brokenMs ? { brokenMs } : {}),
  });
  s.add({
    id: "svc",
    command: process.execPath,
    args: ["-e", code],
    env: { PORT: String(p) },
    cwd: dir,
    health: `http://127.0.0.1:${p}/`,
    ...spec,
  });
  open.push(s);
  return { s, dir, log, port: p };
}

describe("supervisor", () => {
  it("starts, reports ready, stops, and starts again", async () => {
    const { s, dir } = await setup();
    expect(s.status("svc").state).toBe("stopped");
    await s.start("svc");
    await s.ready("svc");
    expect(s.status("svc").state).toBe("running");
    const pid = s.pid("svc");
    await s.start("svc");
    expect(s.pid("svc")).toBe(pid);
    expect(existsSync(join(dir, "run", "svc.pid"))).toBe(true);
    await s.stop("svc");
    expect(alive(pid)).toBe(false);
    expect(existsSync(join(dir, "run", "svc.pid"))).toBe(false);
    await expect(s.ready("svc")).rejects.toThrow(/not running/);
    // on the way back it starts; "stopped" would make "Watch" give up on it
    await s.start("svc");
    await s.ready("svc");
    const seen = new Set<string>();
    const look = setInterval(() => seen.add(s.status("svc").state), 1);
    await s.restart("svc");
    await s.ready("svc");
    clearInterval(look);
    expect([...seen]).not.toContain("stopped");
    expect(s.pid("svc")).not.toBe(pid);
  });

  it("notices settings that changed since the start", async () => {
    let level = "none";
    const { s, dir } = await setup(`require("node:fs").writeFileSync("level", process.env.LEVEL); ${SERVE}`, {
      settings: () => ({ LEVEL: level }),
    });
    expect(s.outdated("svc")).toBe(false);
    await s.start("svc");
    await s.ready("svc");
    expect(s.outdated("svc")).toBe(false);
    level = "required";
    expect(s.outdated("svc")).toBe(true);
    await s.restart("svc");
    await s.ready("svc");
    expect(s.outdated("svc")).toBe(false);
    expect(readFileSync(join(dir, "level"), "utf8")).toBe("required");
  });

  it("starts a crashed service again and keeps its log", async () => {
    const { s } = await setup(`console.log("hello"); ${SERVE}`);
    await s.start("svc");
    await s.ready("svc");
    const pid = s.pid("svc") as number;
    process.kill(pid, "SIGKILL");
    await until(() => !!s.pid("svc") && s.pid("svc") !== pid);
    await s.ready("svc");
    expect(s.logs("svc", 10)).toBe("hello\nhello");
    expect(s.logs("svc", 1)).toBe("hello");
  });

  it("gives up on a service that keeps crashing, says why, and tries again when asked", async () => {
    const { s, log, dir } = await setup(`if (!require("node:fs").existsSync("fixed")) process.exit(3); ${SERVE}`);
    await s.start("svc");
    await until(() => s.status("svc").state === "failed");
    expect(s.status("svc").note).toBe("exit code 3");
    expect(log.filter((l) => l.includes("started (pid"))).toHaveLength(5);
    await expect(s.ready("svc")).rejects.toThrow(/exit code 3/);
    writeFileSync(join(dir, "fixed"), "");
    await s.restart("svc");
    await s.ready("svc");
  });

  it("reports a program that cannot be started, and one whose preparation fails", async () => {
    const a = await setup(SERVE, { command: "/nowhere/program" });
    await a.s.start("svc");
    await until(() => a.s.status("svc").state === "failed");
    expect(a.s.status("svc").note).toMatch(/ENOENT/);
    const b = await setup(SERVE, {
      prepare: () => {
        throw new Error("disk full");
      },
    });
    await b.s.start("svc");
    expect(b.s.status("svc")).toMatchObject({ state: "failed", note: "disk full" });
  });

  it("does not start a service again that was stopped between crash and retry", async () => {
    const { s } = await setup("process.exit(1)");
    await s.start("svc");
    await until(() => !!s.status("svc").note);
    await s.stop("svc");
    await new Promise((r) => setTimeout(r, 200));
    expect(s.status("svc").state).toBe("stopped");
    expect(s.pid("svc")).toBeUndefined();
  });

  it("ends what the service had started, also when it crashed", async () => {
    const child = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); require("node:fs").appendFileSync("child", c.pid + "\\n");`;
    const { s, dir } = await setup(`${child} ${SERVE}`);
    const pids = () => readFileSync(join(dir, "child"), "utf8").trim().split("\n").map(Number);
    await s.start("svc");
    await s.ready("svc");
    process.kill(s.pid("svc") as number, "SIGKILL");
    await until(() => pids().length === 2);
    await until(() => !alive(pids()[0]));
    await s.ready("svc");
    await s.stop("svc");
    await until(() => !alive(pids()[1]));
  });

  it("does not take a start-up page for the service", async () => {
    const { s } = await setup(
      `const t = Date.now(); require("node:http").createServer((q, r) => r.end(Date.now() - t < 700 ? "Degraded" : "Healthy")).listen(process.env.PORT, "127.0.0.1");`,
      { healthy: "Healthy" },
    );
    const t = Date.now();
    await s.start("svc");
    await s.ready("svc");
    expect(Date.now() - t).toBeGreaterThan(700);
  });

  /** Says "Degraded" from the start on, and "Healthy" after `ms`; with `quiet`, nothing from then on. */
  const slow = (ms: number, quiet = false) =>
    `const t = Date.now(); require("node:http").createServer((q, r) => { const late = Date.now() - t > ${ms}; if (!late) r.end("Degraded"); else if (!${quiet}) r.end("Healthy"); }).listen(process.env.PORT, "127.0.0.1");`;
  const startup = { healthy: "Healthy", broken: "Unhealthy" };

  it("waits longer for a service that says it is still starting, and says so once (#84)", async () => {
    const { s } = await setup(slow(2500), startup);
    await s.start("svc");
    // without the patience it would be given up
    await expect(s.ready("svc", 1000)).rejects.toThrow(/was still starting after 1 s; its log: .*svc\.log/);
    let told = 0;
    await s.ready("svc", 1000, { patientMs: 20_000, busy: () => told++ });
    expect(s.status("svc").state).toBe("running");
    expect(told).toBeLessThanOrEqual(1);
  });

  it("gives up on one that is still starting when its patience ends, and on one that falls silent (#84)", async () => {
    const a = await setup(slow(60_000), startup);
    await a.s.start("svc");
    let told = 0;
    await expect(a.s.ready("svc", 500, { patientMs: 1500, busy: () => told++ })).rejects.toThrow(/still starting/);
    expect(told).toBe(1);
    const b = await setup(slow(800, true), startup);
    await b.s.start("svc");
    const t = Date.now();
    await expect(b.s.ready("svc", 1000, { patientMs: 60_000 })).rejects.toThrow(/did not come up within/);
    expect(Date.now() - t).toBeLessThan(10_000);
  });

  it("gives a service that never answers no more time than before (#84)", async () => {
    const { s } = await setup("setInterval(() => {}, 1000)", startup);
    await s.start("svc");
    const t = Date.now();
    await expect(s.ready("svc", 700, { patientMs: 60_000 })).rejects.toThrow(/did not come up within 1 s/);
    expect(Date.now() - t).toBeLessThan(5000);
    // nor one that says its start has failed
    const b = await setup(SERVE.replace("Healthy", "Unhealthy"), startup);
    await b.s.start("svc");
    await expect(b.s.ready("svc", 700, { patientMs: 60_000 })).rejects.toThrow(/did not come up within/);
  });

  /** Says what the file "says" holds; nothing while there is none. */
  const saying = `const fs = require("node:fs"); require("node:http").createServer((q, r) => { if (fs.existsSync("says")) r.end(fs.readFileSync("says", "utf8")); }).listen(process.env.PORT, "127.0.0.1");`;

  it("gives up on a service that keeps saying that its start failed, and starts it anew when asked (#84)", async () => {
    const { s, dir, log } = await setup(saying, startup, undefined, 800);
    writeFileSync(join(dir, "says"), "Unhealthy");
    await s.start("svc");
    const pid = s.pid("svc");
    const t = Date.now();
    await expect(s.ready("svc", 30_000)).rejects.toThrow(/not running \(its start failed\); its log: .*svc\.log/);
    expect(Date.now() - t).toBeGreaterThanOrEqual(800);
    expect(s.status("svc")).toMatchObject({ state: "failed", note: "its start failed" });
    // the process still shows its log, and is told so once
    expect(s.pid("svc")).toBe(pid);
    expect(log.filter((l) => l.includes("its start failed"))).toHaveLength(1);
    await expect(s.ready("svc", 30_000)).rejects.toThrow(/not running/);
    writeFileSync(join(dir, "says"), "Healthy");
    await s.restart("svc");
    await s.ready("svc");
    expect(s.pid("svc")).not.toBe(pid);
    expect(s.status("svc").note).toBeUndefined();
  });

  it("leaves a service that gave up alone when its process ends (#84)", async () => {
    const { s, dir } = await setup(saying, startup, undefined, 500);
    writeFileSync(join(dir, "says"), "Unhealthy");
    await s.start("svc");
    await expect(s.ready("svc", 30_000)).rejects.toThrow(/its start failed/);
    process.kill(s.pid("svc") as number, "SIGKILL");
    await until(() => !s.pid("svc"));
    await new Promise((r) => setTimeout(r, 200));
    expect(s.pid("svc")).toBeUndefined();
    expect(s.status("svc")).toMatchObject({ state: "failed", note: "its start failed" });
    writeFileSync(join(dir, "says"), "Healthy");
    await s.start("svc");
    await s.ready("svc");
    expect(s.status("svc").state).toBe("running");
  });

  it("does not count the time in which nobody asked (#84)", async () => {
    const { s, dir } = await setup(saying, startup, undefined, 700);
    // the wait of the start itself asks on: until the first answer there is none for it to see
    await s.start("svc");
    const entry = (s as unknown as { services: Map<string, { broken?: { since: number; seen: number } }> }).services;
    writeFileSync(join(dir, "says"), "Unhealthy");
    await until(() => !!entry.get("svc")?.broken);
    const e = entry.get("svc") as { broken?: { since: number; seen: number } };
    e.broken = { since: Date.now() - 60_000, seen: Date.now() - 50_000 };
    await new Promise((r) => setTimeout(r, 300));
    expect(s.status("svc").state).toBe("starting");
    await until(() => s.status("svc").state === "failed");
  });

  it("does not take a slow conversion, a silent service or a passing failure for one that gave up (#84)", async () => {
    const { s, dir } = await setup(saying, startup, undefined, 800);
    await s.start("svc");
    const wait = s.ready("svc", 60_000);
    const say = (what: string) => writeFileSync(join(dir, "says"), what);
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await pause(1200);
    say("Degraded");
    await pause(1200);
    // twice for less than that long, with another answer in between
    for (let i = 0; i < 2; i++) {
      say("Unhealthy");
      await pause(500);
      say("Degraded");
      await pause(600);
      expect(s.status("svc").state).toBe("starting");
    }
    say("Healthy");
    await wait;
    expect(s.status("svc").state).toBe("running");
    // one that runs already is not judged by it
    say("Unhealthy");
    await expect(s.ready("svc", 1500)).rejects.toThrow(/did not come up/);
    expect(s.status("svc").state).toBe("running");
  });

  // Windows asks with Ctrl+Break, and only a service with a console of its own, which the ones of these tests are not
  // (test/desktop.test.ts has that case; scripts/desktop/smoke.ts restarts the real Jellyfin)
  it.skipIf(process.platform === "win32")(
    "stops a service that loses signals during its start only once it is up",
    async () => {
      const late = `let up = false; process.on("SIGTERM", () => { require("node:fs").appendFileSync("signals", up ? "up " : "early "); if (up) process.exit(0); });
      setTimeout(() => { up = true; ${SERVE} }, 600);`;
      const { s, dir } = await setup(late, { stopWhenUp: true });
      await s.start("svc");
      // the program has its handler from here on
      await new Promise((r) => setTimeout(r, 200));
      await s.stop("svc");
      expect(readFileSync(join(dir, "signals"), "utf8")).toBe("up ");
    },
  );

  it("ends the services a killed Loge left behind, and no other process with a reused pid", async () => {
    const a = await setup();
    await a.s.start("svc");
    await a.s.ready("svc");
    const pid = a.s.pid("svc") as number;
    const note = readFileSync(join(a.dir, "run", "svc.pid"), "utf8");
    const other = await setup();
    await other.s.start("svc");
    const innocent = other.s.pid("svc") as number;
    // the state a killed Loge leaves: the notes, and nobody watching the processes
    const next = mkdtempSync(join(tmpdir(), "loge-sup-"));
    const b = await setup(SERVE, {}, next);
    writeFileSync(join(next, "run", "svc.pid"), note);
    writeFileSync(join(next, "run", "old.pid"), `${innocent} 12345\n`);
    writeFileSync(join(next, "run", "torn.pid"), "");
    // its first Supervisor must not start it again
    const ended = a.s.stop("svc");
    expect(await b.s.reap()).toBeLessThanOrEqual(1);
    await ended;
    expect(alive(pid)).toBe(false);
    expect(alive(innocent)).toBe(true);
    expect(existsSync(join(next, "run", "torn.pid"))).toBe(false);
  });

  it("ends what a service had started when the service itself is gone already", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loge-sup-"));
    // the service writes its child's pid and waits; the child ignores SIGTERM. On Windows Node's job would end the child
    // with its parent; what Jellyfin starts is in no such job.
    const leader = spawn(
      process.execPath,
      [
        "-e",
        `const c = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"], detached: ${process.platform === "win32"} }); c.stdout.once("data", () => console.log(c.pid)); setInterval(() => {}, 1000);`,
      ],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    const child = await new Promise<number>((r) => leader.stdout.once("data", (d) => r(Number(d))));
    const pid = leader.pid as number;
    const started = startedAt(pid);
    const died = new Promise((r) => leader.once("exit", r));
    process.kill(pid, "SIGKILL");
    await died;
    expect(alive(child)).toBe(true);
    const b = await setup(SERVE, {}, dir);
    writeFileSync(join(dir, "run", "svc.pid"), `${pid} ${started}\n`);
    expect(await b.s.reap()).toBe(1);
    expect(startedAt(child)).toBeUndefined();
  }, 20_000);

  it("does not take another program on the port for the service", async () => {
    const p = await port();
    const foreign = createHttp((_q, r) => r.end("Healthy"));
    await new Promise<void>((r) => foreign.listen(p, "127.0.0.1", r));
    const { s } = await setup("setInterval(() => {}, 1000)", { health: `http://127.0.0.1:${p}/`, healthy: "Healthy" });
    await s.start("svc");
    let ready = false;
    s.ready("svc").then(
      () => {
        ready = true;
      },
      () => {},
    );
    await new Promise((r) => setTimeout(r, 1200));
    expect(ready).toBe(false);
    foreign.close();
  });
});

it("knows whose connection it is", async () => {
  const server = createHttp((_q, r) => r.end());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port: at } = server.address() as { port: number };
  const c = connect(at, "127.0.0.1");
  await new Promise<void>((r) => c.once("connect", r));
  expect(peerUser(c.localPort as number, at)).toBe(userInfo().uid);
  expect(peerUser(1, at)).toBeUndefined();
  expect(listensOn(process.pid, at)).toBe(true);
  expect(listensOn(process.ppid, at)).toBe(false);
  c.destroy();
  server.close();
});
