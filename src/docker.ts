// Minimal Docker Engine API client over the unix socket (node:http, no dependencies).
import { statSync } from "node:fs";
import { request } from "node:http";
import { StringDecoder } from "node:string_decoder";
import { helperLabels } from "./helpers.ts";
import { cmpVersion } from "./version.ts";

/** Newest Engine API version Loge is written against; older daemons are spoken to in their own version. */
export const API_MAX = "1.47";
/** Oldest Engine API Loge works with: Docker 20.10, the first with everything `create()` uses (DeviceRequests, Init). */
export const API_MIN = "1.41";

/**
 * Pick the API version to speak, like the docker CLI's negotiation: the server's version, capped at what Loge knows.
 * Throws with a plain message when the daemon is too old for Loge, or only accepts versions newer than Loge knows.
 */
export function pickApiVersion(server: { ApiVersion: string; MinAPIVersion?: string }): string {
  const v = cmpVersion(server.ApiVersion, API_MAX) < 0 ? server.ApiVersion : API_MAX;
  if (cmpVersion(v, API_MIN) < 0)
    throw new Error(
      `Docker Engine with API ${server.ApiVersion} is too old for Loge; it needs Docker 20.10 (API ${API_MIN}) or newer.`,
    );
  if (server.MinAPIVersion && cmpVersion(server.MinAPIVersion, v) > 0)
    throw new Error(
      `Docker Engine only accepts API ${server.MinAPIVersion} or newer, Loge speaks up to ${API_MAX}; update Loge.`,
    );
  return v;
}

/** Docker on a Synology: `docker info` says "Synology NAS" there, with its data in /volume1/@docker. */
const synologyDocker = (i: { OperatingSystem?: string; DockerRootDir?: string }): boolean =>
  /synology/i.test(i.OperatingSystem ?? "") || /^\/volume\d+\/@docker/.test(i.DockerRootDir ?? "");

/** Whether Loge runs on a Synology itself. Docker not answering counts as no: this only picks which advice is shown. */
export async function onSynology(docker: Pick<Docker, "info">): Promise<boolean> {
  try {
    return synologyDocker(await docker.info());
  } catch {
    return false;
  }
}

/**
 * What an Engine older than 28 means for Loge (undefined for 28 and newer, or a version that cannot be read). Before
 * Docker 28 a device on the same LAN could add a route to Docker's network and reach a container by its own address:
 * always on the ports that are published (also those published on 127.0.0.1 only), and on every other port too where the
 * host's firewall forwards by default (`iptables -P FORWARD ACCEPT`). So Loge's Caddy was not the only way in.
 * Tried on 24.0.2 with both policies. Release notes, 28.0.0, "Networking" (moby#48724, moby#49325):
 * https://docs.docker.com/engine/release-notes/28/#2800
 * The services keep their own login behind Caddy, so such a visitor meets that login. FlareSolverr has none to ask for.
 *
 * A Synology gets no newer Docker than its Container Manager brings, so "update" would lead nowhere there.
 */
export function oldDockerNote(
  info: { ServerVersion?: string; OperatingSystem?: string; DockerRootDir?: string } | undefined,
): string | undefined {
  const version = info?.ServerVersion;
  const major = Number(/^(\d+)\./.exec(version ?? "")?.[1]);
  if (!info || !Number.isInteger(major) || major >= 28) return undefined;
  const what = `Docker ${version} is older than 28 and does not shield the services' own container ports (not the ones Loge publishes) from your home network: a device there that knows or guesses a container's internal address may reach a service directly, past Loge's sign-in. The services still ask for their own login; only the helper FlareSolverr has none.`;
  return synologyDocker(info)
    ? `${what} Container Manager decides which Docker a Synology has, so there may be no update. If you do not trust every device in your network, use DSM's firewall (Control Panel → Security → Firewall) to allow only the ports Loge publishes.`
    : `${what} Update Docker to 28 or newer when you can.`;
}

/** How long a Docker call may stay silent (no bytes either way) before it is given up: 60 s, `DOCKER_TIMEOUT_MS` on slow hosts. */
export const DEFAULT_TIMEOUT_MS = 60_000;
/**
 * A pull streams progress lines; ten silent minutes mean the daemon or the registry is stuck. Docker downloads only a few
 * layers at a time and says nothing about an image that waits, so the silence of all pulls together counts.
 */
export const PULL_TIMEOUT_MS = 600_000;
/** `/exec/<id>/start` answers only when the command ends (a tool's sync can go quiet for minutes). */
export const EXEC_TIMEOUT_MS = 600_000;
/** Extra time for `/containers/<id>/wait` over the helper's own timeout, so the kill and its answer still arrive. */
const WAIT_MARGIN_MS = 30_000;

function timeoutFromEnv(v: string | undefined): number {
  const n = Number(v);
  return v && Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

/**
 * How Loge's containers log, written out: the daemon's default may be a driver nothing can be read back from (none,
 * syslog), and Loge reads the log of a service and the output of a helper.
 */
export const LOG_CONFIG = { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } };

export class DockerError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Why the Docker socket cannot be used, and what to change: the first thing a new user sees in `docker logs loge` when the
 * `docker run` line is not quite right. The error keeps its code; any other error is returned as it is.
 */
export function explainSocketError(e: Error, path: string, uid = process.getuid?.()): Error {
  const { code } = e as NodeJS.ErrnoException;
  const st = (() => {
    try {
      return statSync(path);
    } catch {
      return undefined;
    }
  })();
  const passIn = `-v /var/run/docker.sock:${path}`;
  const elsewhere = "with rootless Docker the socket is elsewhere on the host: put that path before the colon";
  let why: string;
  if (code === "ENOENT") why = `there is no socket at ${path}. Start Loge's container with ${passIn} (${elsewhere})`;
  else if (code === "ECONNREFUSED" && st?.isDirectory())
    why = `${path} is a folder, not a socket. Docker makes an empty one when the path before the colon in ${passIn} does not exist on the host (${elsewhere})`;
  else if (code === "ECONNREFUSED")
    why = `nothing answers at ${path}. Is Docker running on the host? If it was restarted since, restart Loge's container too`;
  else if ((code === "EACCES" || code === "EPERM") && uid === 0)
    why = `the host does not let Loge's container use ${path}, although it runs as root. With SELinux on the host, start it with --security-opt label=disable`;
  else if (code === "EACCES" || code === "EPERM")
    why = `user ${uid ?? "?"} may not use ${path}. Start Loge's container without --user${st ? `, or add --group-add ${st.gid} (the socket's group)` : ""}`;
  else return e;
  return Object.assign(new Error(`cannot reach Docker: ${why} (${e.message})`, { cause: e }), { code });
}

export interface ContainerSummary {
  Id: string;
  Names: string[];
  Image: string;
  ImageID?: string;
  State: string;
  Status?: string;
  Labels: Record<string, string>;
  /** creation time, unix seconds */
  Created?: number;
  /** published ports; PublicPort only when bound on the host */
  Ports?: { PrivatePort: number; PublicPort?: number; Type: string; IP?: string }[];
  /** the networks it is on, by name */
  NetworkSettings?: { Networks?: Record<string, unknown> | null };
}

export interface ContainerSpec {
  name: string;
  image: string;
  env?: Record<string, string>;
  labels: Record<string, string>;
  /** host port, or "address:port" to bind one host address only ("127.0.0.1:48096") → container port ("8096/tcp") */
  ports?: Record<string, string>;
  /** "source:target[:ro]"; source is a host path (absolute) or a named volume */
  mounts?: string[];
  user?: string;
  init?: boolean;
  network: string;
  aliases: string[];
  cmd?: string[];
  entrypoint?: string[];
  restart?: "unless-stopped" | "no";
  /** host device paths passed through 1:1 (e.g. /dev/dri) */
  devices?: string[];
  /** request all GPUs of a driver (nvidia) through the container toolkit */
  gpus?: "nvidia";
  /** B2.3: the root file system is read-only (the player); writable places come from mounts and `tmpfs` */
  readOnly?: boolean;
  /** Linux capabilities dropped ("ALL") */
  capDrop?: string[];
  /** no program in it gets more rights than it started with (setuid) */
  noNewPrivileges?: boolean;
  /** in-memory mounts: container path → options ("rw,noexec,nosuid,size=16m") */
  tmpfs?: Record<string, string>;
  /** replaces the image's HEALTHCHECK (the player runs from the panel's image, whose check asks the panel) */
  healthcheck?: { test: string[]; intervalSeconds: number; timeoutSeconds: number; retries: number };
  /** the name the container has for itself; without it Docker takes the first 12 hex digits of its id */
  hostname?: string;
}

interface PullLine {
  id?: string;
  status?: string;
  progressDetail?: { current?: number; total?: number };
  error?: string;
  message?: string;
}
function pullLine(line: string): PullLine {
  try {
    return (JSON.parse(line) as PullLine | null) ?? {};
  } catch {
    return {};
  }
}

/** How many bytes of a layer have come, and whether that is all of it. */
type OnLayer = (id: string, bytes: number, whole: boolean) => void;

/**
 * Reads the lines of a pull as they come; a chunk may end in the middle of one. Docker looks only now and then: the end of
 * a layer comes without a number, and one that was quick had none at all. Unpacking counts something else.
 */
function pullLines(onLayer: OnLayer): (chunk: Buffer) => void {
  const text = new StringDecoder("utf8");
  const totals = new Map<string, number>();
  let rest = "";
  return (chunk) => {
    const lines = (rest + text.write(chunk)).split("\n");
    rest = lines.pop() ?? "";
    for (const { id, status, progressDetail: d } of lines.map(pullLine)) {
      if (!id) continue;
      if (status === "Downloading" && d?.current) {
        if (d.total) totals.set(id, d.total);
        onLayer(id, d.current, d.current === d.total);
      } else if (status === "Download complete" && totals.has(id)) onLayer(id, totals.get(id) as number, true);
    }
  };
}

/** "/srv/media:/media" as a mount that Docker refuses when the folder is not there. */
function existingBind(mount: string) {
  const at = mount.lastIndexOf(":");
  return { Type: "bind", Source: mount.slice(0, at), Target: mount.slice(at + 1) };
}

export class Docker {
  private readonly socketPath: string;
  private readonly timeoutMs: number;
  private api?: Promise<string>;
  /** when any pull last said something (`performance.now()`) */
  private pullHeard = Number.NEGATIVE_INFINITY;
  constructor(
    socketPath = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock",
    timeoutMs = timeoutFromEnv(process.env.DOCKER_TIMEOUT_MS),
  ) {
    this.socketPath = socketPath;
    this.timeoutMs = timeoutMs;
  }

  /** The negotiated API version; asked once per instance (`GET /version` is unversioned). */
  apiVersion(): Promise<string> {
    if (!this.api) {
      this.api = this.send("GET", "/version").then((res) => {
        if (res.status !== 200) throw new DockerError(res.status, `GET /version: ${res.status} ${res.body.toString()}`);
        return pickApiVersion(JSON.parse(res.body.toString("utf8")));
      });
      this.api.catch(() => {
        this.api = undefined; // daemon not up yet or too old: ask again next time
      });
    }
    return this.api;
  }

  async raw(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    timeoutMs?: number,
    onData?: (chunk: Buffer) => void,
    heard?: () => number,
  ): Promise<{ status: number; body: Buffer }> {
    return this.send(method, `/v${await this.apiVersion()}${path}`, body, headers, timeoutMs, onData, heard);
  }

  /**
   * One request over the socket. `timeoutMs` is an idle timeout: the call fails once the daemon has sent nothing for
   * that long, so a hung daemon cannot block a run (and its lock) forever, while a pull that keeps streaming goes on.
   * `heard`: when the daemon last said something about this elsewhere (`performance.now()`, which a corrected clock
   * does not move); the time counts from then.
   */
  private send(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    timeoutMs = this.timeoutMs,
    onData?: (chunk: Buffer) => void,
    heard?: () => number,
  ): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const payload =
        body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), "utf8");
      const req = request(
        {
          socketPath: this.socketPath,
          method,
          path,
          headers: {
            ...(payload && !Buffer.isBuffer(body) ? { "Content-Type": "application/json" } : {}),
            ...(payload ? { "Content-Length": String(payload.length) } : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => {
            chunks.push(c);
            onData?.(c);
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
          res.on("error", reject);
        },
      );
      req.on("error", (e) => reject(explainSocketError(e, this.socketPath)));
      let again: ReturnType<typeof setTimeout> | undefined;
      req.on("close", () => clearTimeout(again));
      const silent = () => {
        const left = heard ? heard() + timeoutMs - performance.now() : 0;
        if (left > 0) {
          // not req.setTimeout: a request tells of its timeout only once
          again = setTimeout(silent, left);
          return;
        }
        const where = path.replace(/^\/v[\d.]+/, "");
        reject(new DockerError(0, `Docker did not answer ${method} ${where} within ${timeoutMs / 1000} s`));
        req.destroy();
      };
      req.setTimeout(timeoutMs, silent);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async call<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    ok: number[] = [200, 201, 204],
    timeoutMs?: number,
  ): Promise<T> {
    const res = await this.raw(method, path, body, {}, timeoutMs);
    if (!ok.includes(res.status)) {
      let msg = res.body.toString("utf8");
      try {
        msg = (JSON.parse(msg) as { message?: string }).message ?? msg;
      } catch {}
      throw new DockerError(res.status, `${method} ${path}: ${res.status} ${msg}`);
    }
    if (res.body.length === 0) return undefined as T;
    const text = res.body.toString("utf8");
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  /** Reachability check; negotiates the API version first, so a too-old daemon fails here with a clear message. */
  async ping(): Promise<void> {
    await this.call("GET", "/_ping");
  }

  async hasImage(ref: string): Promise<boolean> {
    const res = await this.raw("GET", `/images/${encodeURIComponent(ref)}/json`);
    return res.status === 200;
  }

  listImages(): Promise<{ Id: string; RepoTags?: string[] | null; Size: number }[]> {
    return this.call("GET", "/images/json");
  }

  /** Never forced: Docker refuses (409) while a container uses the image. A large one takes long on a slow disk. */
  async removeImage(ref: string): Promise<void> {
    await this.call("DELETE", `/images/${encodeURIComponent(ref)}`, undefined, [200, 404], PULL_TIMEOUT_MS);
  }

  /**
   * Pull an image; the API streams progress JSON lines, an error shows up as {"error": …} in the stream. `onLayer` hears
   * how many bytes of a layer have come.
   */
  async pull(ref: string, onLayer?: OnLayer, timeoutMs = PULL_TIMEOUT_MS): Promise<void> {
    const at = ref.lastIndexOf(":");
    const slash = ref.lastIndexOf("/");
    const [image, tag] = at > slash ? [ref.slice(0, at), ref.slice(at + 1)] : [ref, "latest"];
    const lines = onLayer && pullLines(onLayer);
    const res = await this.raw(
      "POST",
      `/images/create?fromImage=${encodeURIComponent(image)}&tag=${encodeURIComponent(tag)}`,
      undefined,
      {},
      timeoutMs,
      (chunk) => {
        this.pullHeard = performance.now();
        lines?.(chunk);
      },
      () => this.pullHeard,
    );
    const text = res.body.toString("utf8");
    const said = text.split("\n").filter(Boolean).map(pullLine);
    const err = said.find((l) => l.error)?.error;
    // a pull that never began is answered with {"message": …}
    if (res.status !== 200 || err)
      throw new DockerError(res.status, `pull ${ref}: ${err ?? said[0]?.message ?? text.slice(0, 300)}`);
  }

  async ensureNetwork(name: string, labels: Record<string, string>): Promise<"created" | "exists"> {
    const res = await this.raw("GET", `/networks/${encodeURIComponent(name)}`);
    if (res.status === 200) return "exists";
    await this.call("POST", "/networks/create", { Name: name, Driver: "bridge", Labels: labels });
    return "created";
  }

  async ensureVolume(
    name: string,
    labels: Record<string, string>,
    driverOpts?: Record<string, string>,
  ): Promise<"created" | "exists"> {
    const res = await this.raw("GET", `/volumes/${encodeURIComponent(name)}`);
    if (res.status === 200) return "exists";
    await this.call("POST", "/volumes/create", {
      Name: name,
      Labels: labels,
      ...(driverOpts ? { Driver: "local", DriverOpts: driverOpts } : {}),
    });
    return "created";
  }

  async hasVolume(name: string): Promise<boolean> {
    const res = await this.raw("GET", `/volumes/${encodeURIComponent(name)}`);
    if (res.status !== 200 && res.status !== 404) throw new Error(`volume ${name}: Docker answered ${res.status}`);
    return res.status === 200;
  }

  listVolumes(label: string): Promise<{ Name: string; Labels: Record<string, string> | null; CreatedAt?: string }[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [label] }));
    return this.call<{
      Volumes: { Name: string; Labels: Record<string, string> | null; CreatedAt?: string }[] | null;
    }>("GET", `/volumes?filters=${filters}`).then((r) => r.Volumes ?? []);
  }

  /** Remove a volume; false if it is still in use. */
  async removeVolume(name: string): Promise<boolean> {
    const res = await this.raw("DELETE", `/volumes/${encodeURIComponent(name)}`);
    return res.status === 204 || res.status === 404;
  }

  info(): Promise<{
    Runtimes?: Record<string, unknown>;
    CDISpecDirs?: string[];
    DiscoveredDevices?: { Source: string; ID: string }[];
    ServerVersion: string;
    DockerRootDir?: string;
    OperatingSystem?: string;
    KernelVersion?: string;
    Name?: string;
    SecurityOptions?: string[];
  }> {
    return this.call("GET", "/info");
  }

  /** Containers with this label, or every container on the host without one. */
  listContainers(label?: string): Promise<ContainerSummary[]> {
    const filters = label ? `&filters=${encodeURIComponent(JSON.stringify({ label: [label] }))}` : "";
    return this.call<ContainerSummary[]>("GET", `/containers/json?all=1${filters}`);
  }

  async inspect(name: string): Promise<
    | {
        Id: string;
        /** Error: why the last start failed; Docker clears it at the next one that works */
        State: {
          Running: boolean;
          Status: string;
          ExitCode?: number;
          OOMKilled?: boolean;
          Error?: string;
          StartedAt?: string;
        };
        RestartCount?: number;
        Mounts?: { Type: string; Name?: string; Destination: string }[];
        Config: { Labels: Record<string, string>; Hostname?: string };
        HostConfig?: { PortBindings?: Record<string, { HostIp?: string; HostPort?: string }[] | null> | null };
        NetworkSettings?: {
          Networks?: Record<string, { IPAddress?: string; GlobalIPv6Address?: string }>;
          /** what Docker published; HostConfig.PortBindings is what was asked for */
          Ports?: Record<string, { HostIp?: string; HostPort?: string }[] | null> | null;
        };
      }
    | undefined
  > {
    const res = await this.raw("GET", `/containers/${encodeURIComponent(name)}/json`);
    if (res.status === 404) return undefined;
    if (res.status !== 200) throw new DockerError(res.status, `inspect ${name}: ${res.body.toString()}`);
    return JSON.parse(res.body.toString("utf8"));
  }

  async create(spec: ContainerSpec): Promise<string> {
    const binds: string[] = [];
    for (const m of spec.mounts ?? []) binds.push(m);
    const exposed: Record<string, object> = {};
    const portBindings: Record<string, { HostIp?: string; HostPort: string }[]> = {};
    for (const [host, cport] of Object.entries(spec.ports ?? {})) {
      exposed[cport] = {};
      const at = host.lastIndexOf(":");
      portBindings[cport] = [at < 0 ? { HostPort: host } : { HostIp: host.slice(0, at), HostPort: host.slice(at + 1) }];
    }
    const body = {
      Image: spec.image,
      Env: Object.entries(spec.env ?? {}).map(([k, v]) => `${k}=${v}`),
      Labels: spec.labels,
      ExposedPorts: exposed,
      ...(spec.user ? { User: spec.user } : {}),
      ...(spec.cmd ? { Cmd: spec.cmd } : {}),
      ...(spec.entrypoint ? { Entrypoint: spec.entrypoint } : {}),
      ...(spec.hostname ? { Hostname: spec.hostname } : {}),
      ...(spec.healthcheck
        ? {
            Healthcheck: {
              Test: spec.healthcheck.test,
              Interval: spec.healthcheck.intervalSeconds * 1e9,
              Timeout: spec.healthcheck.timeoutSeconds * 1e9,
              Retries: spec.healthcheck.retries,
            },
          }
        : {}),
      HostConfig: {
        Binds: binds,
        PortBindings: portBindings,
        RestartPolicy: { Name: spec.restart ?? "unless-stopped" },
        NetworkMode: spec.network,
        Init: spec.init ?? false,
        ...(spec.devices?.length
          ? { Devices: spec.devices.map((d) => ({ PathOnHost: d, PathInContainer: d, CgroupPermissions: "rwm" })) }
          : {}),
        ...(spec.gpus ? { DeviceRequests: [{ Driver: spec.gpus, Count: -1, Capabilities: [["gpu"]] }] } : {}),
        ...(spec.readOnly ? { ReadonlyRootfs: true } : {}),
        ...(spec.capDrop?.length ? { CapDrop: spec.capDrop } : {}),
        ...(spec.noNewPrivileges ? { SecurityOpt: ["no-new-privileges"] } : {}),
        ...(spec.tmpfs && Object.keys(spec.tmpfs).length ? { Tmpfs: spec.tmpfs } : {}),
        LogConfig: LOG_CONFIG,
      },
      // the host's own network has no names in it
      ...(spec.network === "host"
        ? {}
        : { NetworkingConfig: { EndpointsConfig: { [spec.network]: { Aliases: spec.aliases } } } }),
    };
    const res = await this.call<{ Id: string }>(
      "POST",
      `/containers/create?name=${encodeURIComponent(spec.name)}`,
      body,
    );
    return res.Id;
  }

  async start(id: string): Promise<void> {
    await this.call("POST", `/containers/${id}/start`, undefined, [204, 304]);
  }

  async stop(id: string): Promise<void> {
    await this.call("POST", `/containers/${id}/stop?t=20`, undefined, [204, 304, 404]);
  }

  async restart(id: string): Promise<void> {
    await this.call("POST", `/containers/${id}/restart?t=20`, undefined, [204]);
  }

  async remove(id: string): Promise<void> {
    await this.call("DELETE", `/containers/${id}?force=1`, undefined, [204, 404]);
  }

  async rename(id: string, name: string): Promise<void> {
    await this.call("POST", `/containers/${id}/rename?name=${encodeURIComponent(name)}`, undefined, [204]);
  }

  /** Give a local image another name (`repo:tag`). */
  async tag(image: string, repo: string, tag: string): Promise<void> {
    await this.call(
      "POST",
      `/images/${encodeURIComponent(image)}/tag?repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`,
      undefined,
      [200, 201],
    );
  }

  /** Upload a tar archive into a (created or running) container, extracted at `path`. */
  async putArchive(id: string, path: string, tar: Buffer): Promise<void> {
    const res = await this.raw("PUT", `/containers/${id}/archive?path=${encodeURIComponent(path)}`, tar, {
      "Content-Type": "application/x-tar",
    });
    if (res.status !== 200) throw new DockerError(res.status, `archive ${path}: ${res.body.toString()}`);
  }

  /** Read one file from a container (null if it does not exist). */
  async readFile(id: string, path: string): Promise<Buffer | null> {
    const res = await this.raw("GET", `/containers/${id}/archive?path=${encodeURIComponent(path)}`);
    if (res.status === 404) return null;
    if (res.status !== 200) throw new DockerError(res.status, `archive get ${path}: ${res.body.toString()}`);
    return untarFirst(res.body);
  }

  /** Run a command in a running container; returns exit code and combined output. */
  async exec(id: string, cmd: string[], user?: string): Promise<{ code: number; output: string }> {
    const ex = await this.call<{ Id: string }>("POST", `/containers/${id}/exec`, {
      AttachStdout: true,
      AttachStderr: true,
      Cmd: cmd,
      ...(user ? { User: user } : {}),
    });
    const res = await this.raw("POST", `/exec/${ex.Id}/start`, { Detach: false, Tty: false }, {}, EXEC_TIMEOUT_MS);
    const output = demux(res.body);
    const info = await this.call<{ ExitCode: number }>("GET", `/exec/${ex.Id}/json`);
    return { code: info.ExitCode, output };
  }

  /**
   * Run a short-lived helper container to completion and remove it. `mustExist`: a host folder in `mounts` that is not
   * there is an error (`missingFolder` knows it); Docker would make it, empty, otherwise.
   */
  async runOnce(
    image: string,
    cmd: string[],
    mounts: string[],
    network?: string,
    user?: string,
    timeoutMs = 120_000,
    { mustExist = false, entrypoint }: { mustExist?: boolean; entrypoint?: string[] } = {},
  ): Promise<{ code: number; output: string }> {
    const name = `loge-helper-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const res = await this.call<{ Id: string }>("POST", `/containers/create?name=${name}`, {
      Image: image,
      ...(entrypoint ? { Entrypoint: entrypoint } : {}),
      Cmd: cmd,
      ...(user ? { User: user } : {}),
      Labels: helperLabels(timeoutMs),
      HostConfig: {
        ...(mustExist ? { Mounts: mounts.map(existingBind) } : { Binds: mounts }),
        LogConfig: LOG_CONFIG,
        ...(network ? { NetworkMode: network } : {}),
      },
    });
    try {
      await this.start(res.Id);
      const timer = setTimeout(() => void this.raw("POST", `/containers/${res.Id}/kill`).catch(() => {}), timeoutMs);
      const wait = await this.wait(res.Id, timeoutMs).finally(() => clearTimeout(timer));
      return { code: wait.StatusCode, output: await this.helperOutput(res.Id) };
    } finally {
      await this.remove(res.Id);
    }
  }

  /** Block until a container exits; allowed to stay silent for the helper's own timeout plus a margin. */
  wait(id: string, helperTimeoutMs: number): Promise<{ StatusCode: number }> {
    return this.call("POST", `/containers/${id}/wait`, undefined, [200], helperTimeoutMs + WAIT_MARGIN_MS);
  }

  /** What a finished helper wrote. Throws when Docker cannot hand it out, so no error text passes for its output. */
  async helperOutput(id: string, streams: ("stdout" | "stderr")[] = ["stdout", "stderr"]): Promise<string> {
    const res = await this.raw("GET", `/containers/${id}/logs?${streams.map((s) => `${s}=1`).join("&")}`);
    if (res.status === 200) return demux(res.body);
    let why = res.body.toString("utf8");
    try {
      why = (JSON.parse(why) as { message?: string }).message ?? why;
    } catch {}
    throw new DockerError(
      res.status,
      `cannot read the output of a helper container (log driver ${LOG_CONFIG.Type}): ${res.status} ${why.trim()}`,
    );
  }

  async logs(id: string, tail = 50, timestamps = false): Promise<string> {
    const res = await this.raw(
      "GET",
      `/containers/${id}/logs?stdout=1&stderr=1&tail=${tail}${timestamps ? "&timestamps=1" : ""}`,
    );
    return demux(res.body);
  }
}

/** Docker multiplexes stdout/stderr in 8-byte framed chunks when no TTY is attached. */
export function demux(buf: Buffer): string {
  const out: Buffer[] = [];
  let i = 0;
  while (i + 8 <= buf.length) {
    const type = buf[i];
    const len = buf.readUInt32BE(i + 4);
    if (type !== undefined && type > 2) return buf.toString("utf8"); // not framed
    out.push(buf.subarray(i + 8, i + 8 + len));
    i += 8 + len;
  }
  return Buffer.concat(out).toString("utf8");
}

export interface TarEntry {
  path: string;
  content: string | Buffer;
  mode?: number;
  uid?: number;
  gid?: number;
}

/** Minimal ustar writer: regular files only, parent directories implied by docker's extractor. */
export function tar(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, "utf8");
    const h = Buffer.alloc(512);
    if (Buffer.byteLength(e.path) > 100) throw new Error(`tar path too long: ${e.path}`);
    h.write(e.path, 0, 100, "utf8");
    h.write(`${(e.mode ?? 0o644).toString(8).padStart(7, "0")}\0`, 100);
    h.write(`${(e.uid ?? 0).toString(8).padStart(7, "0")}\0`, 108);
    h.write(`${(e.gid ?? 0).toString(8).padStart(7, "0")}\0`, 116);
    h.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    h.write(
      `${Math.floor(Date.now() / 1000)
        .toString(8)
        .padStart(11, "0")}\0`,
      136,
    );
    h.write("        ", 148); // checksum placeholder
    h.write("0", 156); // regular file
    h.write("ustar\0", 257);
    h.write("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/** Content of the first regular file in a tar archive. */
export function untarFirst(buf: Buffer): Buffer | null {
  let i = 0;
  while (i + 512 <= buf.length) {
    const h = buf.subarray(i, i + 512);
    if (h.every((b) => b === 0)) return null;
    const size = Number.parseInt(h.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim() || "0", 8);
    const type = String.fromCharCode(h[156] ?? 48);
    if (type === "0" || type === "\0") return buf.subarray(i + 512, i + 512 + size);
    i += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}
