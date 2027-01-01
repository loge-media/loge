import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { Docker, DockerError, explainSocketError, oldDockerNote, onSynology, pickApiVersion } from "../src/docker.ts";

describe("Docker older than 28", () => {
  it("is warned about, newer ones and unreadable versions are not", () => {
    const old = oldDockerNote({ ServerVersion: "27.5.1", OperatingSystem: "Debian GNU/Linux 13 (trixie)" });
    expect(old).toMatch(/^Docker 27\.5\.1 is older than 28 /);
    expect(old).toContain("The services still ask for their own login");
    expect(old).toMatch(/Update Docker to 28 or newer when you can\.$/);
    expect(old).not.toMatch(/Container Manager|DSM/);
    for (const v of ["28.0.0", "29.9.3", "100.1", undefined, "", "dev", "master-dockerproject-2026"])
      expect(oldDockerNote({ ServerVersion: v }), String(v)).toBeUndefined();
    expect(oldDockerNote(undefined)).toBeUndefined();
  });

  it("does not send a Synology after an update it may never get, but to DSM's firewall", () => {
    for (const host of [{ OperatingSystem: "Synology NAS" }, { DockerRootDir: "/volume1/@docker" }]) {
      const note = oldDockerNote({ ServerVersion: "24.0.2", ...host });
      expect(note).toContain("The services still ask for their own login");
      expect(note).toContain("Control Panel → Security → Firewall");
      expect(note).not.toContain("Update Docker");
    }
    expect(oldDockerNote({ ServerVersion: "28.0.0", OperatingSystem: "Synology NAS" })).toBeUndefined();
  });
});

describe("Loge on a Synology", () => {
  it("is told by docker info, and is no when Docker does not say", async () => {
    const on = (info: () => Promise<object>) => onSynology({ info } as unknown as Docker);
    expect(await on(async () => ({ ServerVersion: "24.0.2", OperatingSystem: "Synology NAS" }))).toBe(true);
    expect(await on(async () => ({ OperatingSystem: "Debian GNU/Linux 13", DockerRootDir: "/var/lib/docker" }))).toBe(
      false,
    );
    expect(await on(async () => ({}))).toBe(false);
    expect(await on(() => Promise.reject(new Error("connect EACCES /var/run/docker.sock")))).toBe(false);
  });
});

describe("pickApiVersion", () => {
  it("speaks the daemon's version, capped at what Loge knows", () => {
    expect(pickApiVersion({ ApiVersion: "1.43", MinAPIVersion: "1.12" })).toBe("1.43");
    expect(pickApiVersion({ ApiVersion: "1.48", MinAPIVersion: "1.24" })).toBe("1.47");
    expect(pickApiVersion({ ApiVersion: "1.41" })).toBe("1.41");
  });

  it("refuses a daemon that is too old, in plain words", () => {
    expect(() => pickApiVersion({ ApiVersion: "1.40", MinAPIVersion: "1.12" })).toThrow(
      "Docker Engine with API 1.40 is too old for Loge; it needs Docker 20.10 (API 1.41) or newer.",
    );
  });

  it("uses 1.47 on a newer daemon only while the daemon still accepts it", () => {
    expect(pickApiVersion({ ApiVersion: "1.52", MinAPIVersion: "1.47" })).toBe("1.47");
    expect(() => pickApiVersion({ ApiVersion: "1.60", MinAPIVersion: "1.50" })).toThrow(
      "Docker Engine only accepts API 1.50 or newer, Loge speaks up to 1.47; update Loge.",
    );
  });
});

describe("Docker client", () => {
  const servers: Server[] = [];
  afterAll(() => {
    for (const s of servers) s.close();
  });

  async function fakeDaemon(api: string): Promise<{ socket: string; paths: string[] }> {
    const socket = join(mkdtempSync(join(tmpdir(), "loge-docker-")), "docker.sock");
    const paths: string[] = [];
    const server = createServer((req, res) => {
      paths.push(req.url ?? "");
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/version") return res.end(JSON.stringify({ ApiVersion: api, MinAPIVersion: "1.12" }));
      if (req.url?.endsWith("/_ping")) return res.end("OK");
      if (req.url?.includes("/containers/json")) return res.end("[]");
      res.statusCode = 404;
      res.end(JSON.stringify({ message: "not found" }));
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(socket, r));
    return { socket, paths };
  }

  it("negotiates once and sends every call with the daemon's version", async () => {
    const { socket, paths } = await fakeDaemon("1.43");
    const docker = new Docker(socket);
    await docker.ping();
    expect(await docker.listContainers("loge.managed=true")).toEqual([]);
    expect(paths[0]).toBe("/version");
    expect(paths.filter((p) => p === "/version")).toHaveLength(1);
    expect(paths.slice(1).every((p) => p.startsWith("/v1.43/"))).toBe(true);
  });

  it("fails ping with the clear message on an old daemon", async () => {
    const { socket } = await fakeDaemon("1.39");
    await expect(new Docker(socket).ping()).rejects.toThrow("needs Docker 20.10");
  });
});

describe("a Docker socket that cannot be used (#7)", () => {
  const failed = (code: string, path: string) => Object.assign(new Error(`connect ${code} ${path}`), { code });
  const dir = mkdtempSync(join(tmpdir(), "loge-socket-"));

  it("says how to pass a missing one in", async () => {
    const path = join(dir, "missing.sock");
    const e = await new Docker(path).ping().catch((x) => x);
    expect(e.message).toContain(`cannot reach Docker: there is no socket at ${path}. Start Loge's container with -v `);
    expect(e.message).toContain(`/var/run/docker.sock:${path}`);
    expect(e.message).toContain("(connect ENOENT");
    expect(e.code).toBe("ENOENT");
  });

  it("knows the folder Docker makes when the host has no socket there", async () => {
    const path = join(dir, "folder.sock");
    mkdirSync(path);
    await expect(new Docker(path).ping()).rejects.toThrow(`${path} is a folder, not a socket`);
  });

  it("asks whether Docker runs when nothing answers", async () => {
    const path = join(dir, "dead.sock");
    writeFileSync(path, "");
    await expect(new Docker(path).ping()).rejects.toThrow("Is Docker running on the host?");
  });

  it("names the user and the socket's group, or SELinux for root", () => {
    const path = join(dir, "closed.sock");
    writeFileSync(path, "");
    const { gid } = statSync(path);
    const user = explainSocketError(failed("EACCES", path), path, 1000).message;
    expect(user).toContain(`user 1000 may not use ${path}`);
    expect(user).toContain(`--group-add ${gid} `);
    const root = explainSocketError(failed("EACCES", path), path, 0).message;
    expect(root).toContain("--security-opt label=disable");
    expect(root).not.toContain("--group-add");
  });

  it("leaves any other error as it is", () => {
    const e = failed("ECONNRESET", "x");
    expect(explainSocketError(e, "x")).toBe(e);
  });
});

describe("Docker client timeouts", () => {
  const servers: Server[] = [];
  afterAll(() => {
    for (const s of servers) s.closeAllConnections();
    for (const s of servers) s.close();
  });

  /** A daemon that answers /version, then hands every other request to `other` (which may never answer). */
  async function daemon(other: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
    const socket = join(mkdtempSync(join(tmpdir(), "loge-docker-")), "docker.sock");
    const server = createServer((req, res) => {
      if (req.url === "/version") return res.end(JSON.stringify({ ApiVersion: "1.47", MinAPIVersion: "1.12" }));
      other(req, res);
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(socket, r));
    return socket;
  }

  it("gives up on a daemon that accepts the call and never answers", async () => {
    const socket = await daemon(() => {});
    const docker = new Docker(socket, 200);
    const started = Date.now();
    await expect(docker.call("GET", "/containers/json")).rejects.toThrow(
      "Docker did not answer GET /containers/json within 0.2 s",
    );
    expect(Date.now() - started).toBeLessThan(2000);
    await expect(docker.ping()).rejects.toBeInstanceOf(DockerError);
  });

  it("lets a pull go on while it keeps streaming progress, longer than the call timeout", async () => {
    const socket = await daemon((req, res) => {
      if (!req.url?.includes("/images/create")) return;
      res.setHeader("Content-Type", "application/json");
      let n = 0;
      const t = setInterval(() => {
        res.write(`${JSON.stringify({ status: "Downloading", progress: `${++n}` })}\n`);
        if (n === 8) {
          clearInterval(t);
          res.end(`${JSON.stringify({ status: "Downloaded newer image" })}\n`);
        }
      }, 50);
    });
    const docker = new Docker(socket, 150);
    const started = Date.now();
    await docker.pull("example/app:1.0");
    expect(Date.now() - started).toBeGreaterThan(300);
  });

  // Docker downloads a few layers at a time and says nothing about an image that waits for its turn: with a slow
  // connection that is far longer than ten minutes.
  it("does not give up on a pull that waits while another one comes in", async () => {
    const done = `${JSON.stringify({ status: "Downloaded newer image" })}\n`;
    let waiting: ServerResponse | undefined;
    const socket = await daemon((req, res) => {
      if (req.url?.includes("waits")) {
        waiting = res;
        return;
      }
      let n = 0;
      const t = setInterval(() => {
        res.write(`${JSON.stringify({ status: "Downloading" })}\n`);
        if (++n < 20) return;
        clearInterval(t);
        res.end(done);
        waiting?.end(done);
      }, 50);
    });
    const docker = new Docker(socket);
    const started = Date.now();
    await Promise.all([
      docker.pull("example/waits:1.0", undefined, 300),
      docker.pull("example/comes:1.0", undefined, 300),
    ]);
    expect(Date.now() - started).toBeGreaterThan(900);
  });

  it("gives up on pulls once none of them has said anything for that long", async () => {
    const socket = await daemon((req, res) => {
      if (!req.url?.includes("stops")) return;
      for (const ms of [0, 100, 200]) setTimeout(() => res.write(`${JSON.stringify({ status: "Downloading" })}\n`), ms);
    });
    const docker = new Docker(socket);
    const started = Date.now();
    const ends = await Promise.allSettled([
      docker.pull("example/waits:1.0", undefined, 300),
      docker.pull("example/stops:1.0", undefined, 300),
    ]);
    expect(ends.map((e) => e.status)).toEqual(["rejected", "rejected"]);
    expect(String((ends[0] as PromiseRejectedResult).reason)).toMatch(/waits.* within 0\.3 s/);
    expect(Date.now() - started).toBeGreaterThan(450);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  // the clock of a board without one of its own, or of a VM that was paused, is put right while the images come in
  for (const [way, to] of [
    ["back", "2001-01-01"],
    ["ahead", "2100-01-01"],
  ] as const)
    it(`counts the same when the clock is put ${way} meanwhile`, async () => {
      const line = `${JSON.stringify({ status: "Downloading" })}\n`;
      let ends = true;
      let waiting: ServerResponse | undefined;
      const socket = await daemon((req, res) => {
        if (req.url?.includes("waits")) {
          waiting = res;
          return;
        }
        let n = 0;
        const t = setInterval(() => {
          res.write(line);
          if (++n < 12) return;
          clearInterval(t);
          if (!ends) return;
          res.end(line);
          waiting?.end(line);
        }, 50);
      });
      const docker = new Docker(socket);
      const both = async () => {
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
        const jump = setTimeout(() => clock.mockReturnValue(Date.parse(to)), 325); // between two lines
        const started = performance.now();
        try {
          const all = ["waits", "comes"].map((x) => docker.pull(`example/${x}:1.0`, undefined, 300));
          const said = await Promise.allSettled(all);
          return { said: said.map((e) => e.status), ms: performance.now() - started };
        } finally {
          clearTimeout(jump);
          clock.mockRestore();
        }
      };
      // the one that waits is kept as long as the other one comes in
      expect((await both()).said).toEqual(["fulfilled", "fulfilled"]);
      // and both are given up once that has stopped
      ends = false;
      const { said, ms } = await both();
      expect(said).toEqual(["rejected", "rejected"]);
      expect(ms).toBeLessThan(2000);
    }, 10_000);

  it("says how much of each layer has come, also when a chunk ends inside a line", async () => {
    const lines = [
      { status: "Pulling fs layer", id: "a" },
      { status: "Downloading", id: "a", progressDetail: { current: 10, total: 100 } },
      { status: "Downloading", id: "b", progressDetail: { current: 5, total: 50 } },
      { status: "Download complete", id: "a", progressDetail: { hidecounts: true } },
      { status: "Download complete", id: "quick", progressDetail: { hidecounts: true } },
      { status: "Extracting", id: "a", progressDetail: { current: 1, units: "s" } },
      { status: "Downloading", id: "b", progressDetail: { current: 50, total: 50 } },
    ];
    const text = lines.map((l) => `${JSON.stringify(l)}\r\n`).join("");
    const socket = await daemon((req, res) => {
      if (!req.url?.includes("/images/create")) return;
      res.write(text.slice(0, 80));
      setTimeout(() => res.end(text.slice(80)), 20);
    });
    const seen: [string, number, boolean][] = [];
    await new Docker(socket).pull("example/app:1.0", (...x) => seen.push(x));
    expect(seen).toEqual([
      ["a", 10, false],
      ["b", 5, false],
      ["a", 100, true],
      ["b", 50, true],
    ]);
  });

  it("gives the words of a pull that never began, not their JSON", async () => {
    const why = 'Get "https://registry.example/v2/": dial tcp: lookup registry.example: no such host';
    const socket = await daemon((req, res) => {
      if (!req.url?.includes("/images/create")) return;
      res.statusCode = 500;
      res.end(`${JSON.stringify({ message: why })}\n`);
    });
    await expect(new Docker(socket).pull("registry.example/app:1.0")).rejects.toThrow(
      new DockerError(500, `pull registry.example/app:1.0: ${why}`),
    );
  });

  it("waits for a helper as long as its own timeout, not the call timeout", async () => {
    const socket = await daemon((req, res) => {
      if (req.url?.endsWith("/wait")) setTimeout(() => res.end(JSON.stringify({ StatusCode: 0 })), 400);
    });
    const docker = new Docker(socket, 100);
    expect(await docker.wait("abc", 500)).toEqual({ StatusCode: 0 });
  });

  it("reads the default from DOCKER_TIMEOUT_MS", async () => {
    const socket = await daemon(() => {});
    const before = process.env.DOCKER_TIMEOUT_MS;
    process.env.DOCKER_TIMEOUT_MS = "150";
    try {
      await expect(new Docker(socket).call("GET", "/info")).rejects.toThrow("within 0.15 s");
    } finally {
      if (before === undefined) delete process.env.DOCKER_TIMEOUT_MS;
      else process.env.DOCKER_TIMEOUT_MS = before;
    }
  });
});
