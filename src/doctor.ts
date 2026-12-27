// loge doctor: one look at Docker, /data, storage, sources, accounts, the containers, the last run and the jobs, as a list
// of checks to paste into an issue. The CLI prints them; the panel's Doctor page shows them with the area each belongs to,
// the panel action that may fix it, and a support report without private details (`diagnose`).
// It only reads: GET requests to Docker, no run lock, nothing written to /data, nothing pulled, started or removed.
import { accessSync, constants, existsSync, readdirSync, readFileSync, statfsSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { PANEL_PORT } from "./access.ts";
import { adoptedHealth, endpoints, kindOf, TITLES } from "./adopt.ts";
import { NETWORK, type Service, specHash, versions } from "./catalog.ts";
import {
  type Config,
  hostProblems,
  LEFT_OUT,
  loadConfig,
  proxyProblem,
  RUNS_IN_UTC,
  timeZoneProblem,
} from "./config.ts";
import { Secrets } from "./ctx.ts";
import { inUnnamedVolume, unnamedVolumeNote } from "./data-volume.ts";
import { AREAS, type Area, checkTitle, type DoctorCheck, type Fix, fixLabel } from "./diagnosis.ts";
import { lookAtHost } from "./discovery.ts";
import { type ContainerSummary, Docker, oldDockerNote } from "./docker.ts";
import { FRONT } from "./front.ts";
import { asMade, leftOut } from "./front-door.ts";
import { HELPER_LABEL, leftover } from "./helpers.ts";
import { fromTheFuture, type JobState, jobStates, nextRun } from "./jobs.ts";
import { LockedError, lockHolder, lockProblem } from "./lock.ts";
import { notifyState } from "./notify.ts";
import { ownImageName, resolveOwnImage } from "./own-image.ts";
import { onPublicAddress } from "./panel/exposure.ts";
import type { Check, RunSummary } from "./panel/runner.ts";
import { jobs, services } from "./plugins/index.ts";
import type { Job } from "./plugins/types.ts";
import { quickHealth } from "./probe.ts";
import { portOwner, selfId } from "./reconcile.ts";
import { type CheckResult, lastCheck } from "./releases.ts";
import { scrub, secretValues } from "./scrub.ts";
import { Store } from "./secrets.ts";
import { blindContainers, FOLDERS_KEY, nasVolumesFor, storageGone, within } from "./storage.ts";
import { LOW } from "./stream-space.ts";
import { peekPlan } from "./update.ts";
import { cmpVersion } from "./version.ts";

export type { DoctorCheck } from "./diagnosis.ts";

/** The part of the Docker client doctor uses: reads only. */
export type ReadDocker = Pick<Docker, "apiVersion" | "info" | "listContainers" | "inspect"> &
  Partial<Pick<Docker, "listVolumes" | "hasImage" | "runOnce" | "exec">>;

/** Where doctor runs, which decides how (and whether) it reaches the services' health URLs. */
export type Where = "host" | "network" | "outside";
const WHERE: Record<Where, string> = {
  host: "on the host",
  network: `in a container on the "${NETWORK}" network`,
  outside: `in a container outside the "${NETWORK}" network`,
};

export interface DoctorOpts {
  /** loge.yaml, if it is not <dataDir>/loge.yaml */
  configPath?: string;
  docker?: ReadDocker;
  now?: number;
  health?: (url: string) => Promise<boolean>;
  where?: Where;
  /** bytes an unprivileged user can still write on the file system of `path` */
  freeBytes?: (path: string) => number | undefined;
}

/** Below this much free space pulls, databases and settings start to fail. */
const LOW_BYTES = 2 ** 30;

/** The checks as the command line prints them: name, ok, detail. */
export async function doctor(dataDir: string, opts: DoctorOpts = {}): Promise<Check[]> {
  return (await collect(dataDir, opts)).checks.map(({ name, ok, detail }) => ({ name, ok, detail }));
}

/** The panel's Doctor page: every check with its area and fix, and the support report to copy. */
export interface Diagnosis {
  at: string;
  version: string;
  checks: DoctorCheck[];
  /** the checks as text without keys, passwords or private names (see `supportReport`) */
  report: string;
}

export async function diagnose(dataDir: string, opts: DoctorOpts = {}): Promise<Diagnosis> {
  const now = opts.now ?? Date.now();
  const { checks, config, lockHost, others, people, folders } = await collect(dataDir, { ...opts, now });
  const extra: [string | undefined, string][] = [
    [lockHost, "<host>"],
    [hostname(), "<host>"],
    // containers that are neither Loge's nor adopted: the Ports check names them
    ...others.map((n): [string, string] => [n, "<other container>"]),
  ];
  return {
    at: new Date(now).toISOString(),
    version: versions.loge,
    checks,
    report: supportReport(checks, { now, config, extra, people, folders }),
  };
}

async function collect(
  dataDir: string,
  opts: DoctorOpts,
): Promise<{
  checks: DoctorCheck[];
  config?: Config;
  lockHost?: string;
  others: string[];
  people: string[];
  folders: string[];
}> {
  const docker = opts.docker ?? new Docker();
  const now = opts.now ?? Date.now();
  const health = opts.health ?? quickHealth;
  const freeBytes = opts.freeBytes ?? free;
  const checks: DoctorCheck[] = [];
  const add = (
    name: string,
    ok: boolean,
    detail: string,
    area: Area,
    more: Pick<DoctorCheck, "fix" | "unknown"> = {},
  ) => checks.push({ name, ok, detail, area, ...more });

  // 1. Docker
  let all: ContainerSummary[] | undefined;
  let dockerRoot: string | undefined;
  let where: Where = opts.where ?? (existsSync("/.dockerenv") ? "outside" : "host");
  try {
    const api = await docker.apiVersion();
    const info = await docker.info();
    dockerRoot = info.DockerRootDir;
    all = await docker.listContainers();
    if (!opts.where && where !== "host") where = (await onNetwork(docker)) ? "network" : "outside";
    // Docker does not report free space; its root dir can only be measured where it is visible, on the host.
    const space = info.DockerRootDir && where === "host" ? freeBytes(info.DockerRootDir) : undefined;
    const old = oldDockerNote(info);
    const low = space !== undefined && space < LOW_BYTES;
    add(
      "Docker",
      !low,
      `Docker ${info.ServerVersion}, API ${api}${info.DockerRootDir ? `, root dir ${info.DockerRootDir}` : ""}${
        space === undefined ? "" : ` (${gb(space)} free${low ? ": almost full" : ""})`
      }${old ? `. Warning: ${old}` : ""}`,
      low ? "storage" : "system",
    );
  } catch (e) {
    all = undefined;
    const code = (e as NodeJS.ErrnoException).code;
    const { message } = e as Error;
    add(
      "Docker",
      false,
      // the usual reasons say so themselves (explainSocketError)
      typeof code === "string" && !message.startsWith("cannot reach Docker")
        ? `cannot reach Docker: ${message}`
        : message,
      code === "EACCES" || code === "EPERM" ? "permissions" : "system",
    );
  }

  // 2. Loge
  add("Loge", true, `version ${versions.loge}, doctor runs ${WHERE[where]}`, "system");
  const holder = lockHolder(dataDir, now);
  if (holder)
    add(
      "Run lock",
      true,
      `${new LockedError(holder).message} on ${holder.host}; the checks below may catch it halfway`,
      "runs",
    );
  // read from the state file only: a file that cannot be read is reported below
  let open = false;
  try {
    open = onPublicAddress(new Store(dataDir, { readOnly: true }));
  } catch {}
  if (open)
    add(
      "Panel over http",
      true,
      "this host has a public address, and the panel answers there without encryption. Whether a firewall keeps the " +
        "internet out cannot be seen from here. Without one, others on the way can read the password and take over the " +
        "session, which controls Docker. Open the panel by its https address (Access: own domain or Tailscale), and " +
        `publish its port on this machine only: -p 127.0.0.1:${PANEL_PORT}:${PANEL_PORT}`,
      "system",
      { unknown: true, fix: { kind: "page", to: "/access" } },
    );
  const unreadable = lockProblem(dataDir);
  if (unreadable) add("Run lock", false, `${unreadable}. Until then no Apply, job or update can start`, "permissions");
  checks.push(dataCheck(dataDir, freeBytes));
  // only where Loge has run: `doctor` started without Loge's volume has an empty one of its own (see loge.yaml below)
  if (
    all &&
    existsSync(join(dataDir, "panel.db")) &&
    (await inUnnamedVolume(docker, dataDir, where !== "host").catch(() => false))
  )
    add("Data volume", false, unnamedVolumeNote(dataDir), "storage");
  const empty = emptySecrets(dataDir);
  if (empty.length)
    add(
      "Secret files",
      false,
      `empty, probably cut short by a crash: ${empty.join(", ")} in ${join(dataDir, "secrets")}. ` +
        "Restore them from an export (`loge import`), or delete them so the next Apply makes new ones " +
        "(a service whose login or API key one held then needs that login set again).",
      "accounts",
    );

  const store = new Store(dataDir, { readOnly: true });
  const configPath = opts.configPath ?? join(dataDir, "loge.yaml");
  let config: Config | undefined;
  if (!existsSync(configPath)) {
    add(
      "loge.yaml",
      false,
      `no ${configPath}: the setup in the panel is not finished, or this is not Loge's data volume`,
      "system",
      { fix: { kind: "page", to: "/start" } },
    );
  } else {
    try {
      let unknown: string[] = [];
      config = loadConfig(configPath, (keys) => {
        unknown = keys;
      });
      add("loge.yaml", true, describe(config), "system");
      if (unknown.length)
        add(
          "loge.yaml keys",
          false,
          `unknown and ignored: ${unknown.join(", ")}. A typo, or a setting of a newer Loge`,
          "system",
        );
      const zone = timeZoneProblem(config.timezone);
      if (zone)
        add("Time zone", false, `${zone}. ${RUNS_IN_UTC}`, "system", { fix: { kind: "page", to: "/language" } });
      const names = hostProblems(config);
      if (names.length)
        add("Host names", false, `${names.join("; ")}. ${LEFT_OUT}`, "system", {
          fix: { kind: "page", to: "/access" },
        });
      const proxies =
        config.access.mode === "proxy" && config.plugins.includes("player")
          ? (config.player?.trustedProxies ?? []).flatMap((p) => proxyProblem(p) ?? [])
          : [];
      if (proxies.length)
        add("Trusted proxies", false, `${proxies.join("; ")}.`, "system", { fix: { kind: "page", to: "/access" } });
    } catch (e) {
      // a YAML syntax error quotes the offending lines after a blank line; those may hold credentials
      add("loge.yaml", false, (e as Error).message.split("\n\n")[0] ?? "", "system", {
        fix: { kind: "page", to: "/start" },
      });
    }
  }

  // 3. Services
  let wanted: Service[] | undefined;
  /** host ports Caddy does without since the last Apply */
  let notOpen: number[] = [];
  try {
    notOpen = leftOut(store);
  } catch {} // a broken state.json has its own check
  if (config) {
    try {
      // `loge doctor` is a process of its own: without Loge's image planning leaves the player out, and a running player
      // would look switched off
      if (config.plugins.includes("player")) {
        await resolveOwnImage(docker).catch(() => undefined);
        await lookAtHost(docker).catch(() => undefined);
      }
      wanted = services(config, new Secrets(store, config));
      if (store.missing.size)
        add(
          "Secrets",
          false,
          `not created yet: ${[...store.missing].sort().join(", ")}. Apply creates them and the containers that use them.`,
          "accounts",
          { fix: { kind: "apply" } },
        );
    } catch (e) {
      add("Services", false, `cannot work out the containers loge.yaml asks for: ${(e as Error).message}`, "services", {
        fix: { kind: "page", to: "/start" },
      });
    }
  }
  if (!all) {
    add("Services", false, "not checked: Docker is not reachable", "services");
  } else {
    const managed = all.filter((c) => c.Labels["loge.managed"] === "true");
    const url = (svc: Service) =>
      !svc.port
        ? undefined
        : where === "network"
          ? `http://${svc.id}:${svc.port}`
          : where === "host" && (svc.hostPort ?? openPort(svc))
            ? `http://127.0.0.1:${svc.hostPort ?? openPort(svc)}`
            : undefined;
    checks.push(
      ...(await Promise.all(
        (wanted ?? []).map((svc) => {
          const ct = ownContainer(managed, svc);
          return serviceCheck(asMade(svc, notOpen), ct, url(svc), health);
        }),
      )),
    );
    for (const c of managed) {
      const id = c.Labels["loge.service"];
      if (!id || wanted?.some((w) => w.id === id)) continue;
      const running = c.State === "running";
      if (!wanted)
        add(`Service ${id}`, true, `${c.Status || c.State} (not compared: no usable loge.yaml)`, "services", {
          unknown: true,
        });
      else if (running)
        add(`Service ${id}`, false, "running, but its plugin is switched off: run Apply to stop it", "services", {
          fix: { kind: "apply" },
        });
      else add(`Service ${id}`, true, "stopped: its plugin is switched off (its data is kept)", "services");
    }
    if (config) checks.push(...(await adoptedChecks(config, all, store, where, health)));
    if (where === "outside" && (wanted?.some((w) => w.health) || Object.keys(config?.adopt ?? {}).length))
      add(
        "Health checks",
        true,
        `skipped: this container cannot reach the services. Add --network ${NETWORK} to the docker run line to include them.`,
        "services",
        { unknown: true },
      );
  }

  // 4. Storage, sources, accounts and the playback test: loge.yaml next to what the last run found
  let last: RunSummary | undefined;
  let lastReadable = true;
  try {
    last = store.get<RunSummary>("panel.lastRun");
  } catch {
    lastReadable = false; // reported under "state.json" below
  }
  if (config) {
    checks.push(await storageCheck(config, store, lastReadable ? last : undefined, all ? docker : undefined, now));
    const src = sourcesCheck(config);
    if (src) checks.push(src);
    checks.push(appsLoginCheck(config, store));
    checks.push(playbackCheck(config, lastReadable ? last : undefined, now));
  }

  // 5. Last run, 6. Jobs (both from state.json)
  try {
    checks.push(...lastRunChecks(store.get<RunSummary>("panel.lastRun"), now, checks));
    checks.push(...jobChecks(jobStates(store), config ? jobs(config) : undefined, now));
    // where to is not said: the address often holds a topic or a token
    const sent = config?.notify ? notifyState(store).last : undefined;
    if (sent && !sent.ok)
      add(
        "Messages",
        false,
        `the last one${whenOf(sent.at, now)} did not arrive: ${sent.detail}. Check notify.url in loge.yaml`,
        "runs",
      );
  } catch (e) {
    // Store's message names the file and the way out, not the parser's message, which would quote the file's logins
    add("state.json", false, `${(e as Error).message} Last run and jobs are unknown.`, "system");
  }

  // 7. Updates and the clock, from what the daily release check and the last update left on disk
  try {
    checks.push(...releaseChecks(lastCheck(store), now));
  } catch {} // state.json: reported above
  checks.push(...planChecks(dataDir, now));

  // 8. Leftovers
  if (all) {
    const helpers = all.filter((c) => c.Labels[HELPER_LABEL] === "true");
    const left = helpers.filter((c) => leftover(c, now));
    const names = (list: ContainerSummary[]) => list.map((c) => `${nameOf(c)} (${c.Status || c.State})`).join(", ");
    if (left.length)
      add(
        "Leftovers",
        false,
        `${left.length} helper container${left.length === 1 ? "" : "s"} left behind by an interrupted run: ${names(left)}. The next Apply or panel start removes them.`,
        "system",
        { fix: { kind: "apply" } },
      );
    else
      add(
        "Leftovers",
        true,
        helpers.length ? `none; at work right now: ${names(helpers)}` : "no helper containers",
        "system",
      );

    // A port only conflicts while Loge's own container is not the one holding it.
    const taken = (wanted ?? []).flatMap((svc) => {
      const mine = ownContainer(all, svc);
      if (mine?.State === "running") return [];
      const others = all.filter((c) => c !== mine);
      return hostPorts(svc).flatMap((port) => {
        const owner = portOwner(port, others);
        return owner ? [`port ${port} (${svc.id}) is published by container "${nameOf(owner)}"`] : [];
      });
    });
    // The front door runs, but without a port that something else had at the last Apply.
    const missing = (wanted ?? []).flatMap((svc) =>
      (ownContainer(all, svc) ? notOpen : []).flatMap((port) => {
        const id = svc.front?.sites[port];
        if (!id) return [];
        const owner = portOwner(port, all);
        const who = owner
          ? `container "${nameOf(owner)}" publishes it. Stop that container or free the port, then run Apply`
          : `it was taken at the last Apply. If a program on this host still has it (ss -ltnp 'sport = :${port}'), stop that first, then run Apply`;
        return [`port ${port} (${id}) is not open: ${who}`];
      }),
    );
    if (missing.length) add("Ports", false, `${missing.join("; ")}.`, "services", { fix: { kind: "apply" } });
    if (taken.length)
      add("Ports", false, `${taken.join("; ")}. Stop that container or free the port, then run Apply.`, "services", {
        fix: { kind: "page", to: "/adopt" },
      });
    else if (wanted && !missing.length)
      add("Ports", true, "no other container publishes a port Loge needs", "services");
  }

  const secrets = secretValues(dataDir, config);
  const others = (all ?? [])
    .filter((c) => c.Labels["loge.managed"] !== "true" && c.Labels[HELPER_LABEL] !== "true")
    .map(nameOf);
  return {
    checks: checks.map((c) => ({ ...c, detail: scrub(c.detail, secrets) })),
    config,
    lockHost: holder?.host,
    others,
    ...personal(config ?? rawYaml(configPath), lastReadable ? last : undefined, dockerRoot),
  };
}

/** Print the checks (a table, or the list as JSON); the exit code: 0 when every check is ok, else 1. */
export async function runDoctor(dataDir: string, opts: DoctorOpts & { json?: boolean } = {}): Promise<number> {
  const checks = await doctor(dataDir, opts);
  console.log(opts.json ? JSON.stringify(checks, null, 2) : formatChecks(checks));
  return checks.every((c) => c.ok) ? 0 : 1;
}

export function formatChecks(checks: Check[]): string {
  const rows = checks.map((c) => [c.ok ? "ok" : "FAILED", checkTitle(c.name), c.detail.replace(/\s+/g, " ").trim()]);
  const head = ["status", "check", "detail"];
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) => r.map((c, i) => (i === 2 ? c : c.padEnd(w[i] ?? 0))).join("  ");
  const failed = checks.filter((c) => !c.ok).length;
  return [
    line(head),
    w.map((n) => "-".repeat(Math.min(n, 40))).join("  "),
    ...rows.map(line),
    "",
    failed ? `${failed} of ${checks.length} checks failed` : `all ${checks.length} checks ok`,
    "Nothing was changed. Keys and passwords are left out; folder, host and container names are not.",
  ].join("\n");
}

// ------------------------------------------------------------------ the single checks

/** Whether this container is attached to the loge network (then services answer by name, as for the panel). */
async function onNetwork(docker: ReadDocker): Promise<boolean> {
  try {
    return !!(await docker.inspect(selfId()))?.NetworkSettings?.Networks?.[NETWORK];
  } catch {
    return false;
  }
}

function free(path: string): number | undefined {
  try {
    const s = statfsSync(path);
    return s.bavail * s.bsize;
  } catch {
    return undefined;
  }
}

/**
 * Writable is asked of the kernel (access(2)) instead of tried with a file: a probe file would be a write to /data, and
 * one that a crash leaves behind. access covers permissions and read-only mounts; a full disk shows in the free space.
 */
function dataCheck(dataDir: string, freeBytes: (path: string) => number | undefined): DoctorCheck {
  const name = "Data folder";
  const area = "permissions";
  if (!existsSync(dataDir))
    return {
      name,
      area,
      ok: false,
      detail: `${dataDir} does not exist: pass Loge's data volume in (-v loge-data:/data)`,
    };
  const locked: string[] = [];
  const files = ["secrets", "loge.yaml", "state.json", "state.json.lock", "state.json.lock.next"].map((n) =>
    join(dataDir, n),
  );
  for (const p of [dataDir, ...files]) {
    try {
      if (!existsSync(p)) continue;
      accessSync(p, statSync(p).isDirectory() ? constants.W_OK | constants.X_OK : constants.W_OK);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      locked.push(
        `${p} (${code === "EROFS" ? "read-only file system" : code === "EACCES" ? `no permission for uid ${process.getuid?.() ?? "?"}` : code})`,
      );
    }
  }
  const space = freeBytes(dataDir);
  const low = space !== undefined && space < LOW_BYTES;
  // not a fault, and a small disk may always look like this: said, so that a hitch in a film finds its reason here
  const tight = !low && space !== undefined && space < LOW;
  const size =
    space === undefined
      ? ""
      : `, ${gb(space)} free${low ? ": almost full" : tight ? ": little room, a film that Jellyfin has to convert can take several GB" : ""}`;
  if (locked.length)
    return {
      name,
      area,
      ok: false,
      detail: `Loge cannot write ${locked.join(", ")}: settings and secrets cannot be saved${size}`,
    };
  return { name, area: low ? "storage" : area, ok: !low, detail: `${dataDir} is writable${size}` };
}

/** Secret files that exist but hold nothing: Store.secret() refuses them instead of making a value that no longer fits. */
function emptySecrets(dataDir: string): string[] {
  try {
    return readdirSync(join(dataDir, "secrets"))
      .filter((f) => !f.endsWith(".tmp"))
      .filter((f) => {
        try {
          const p = join(dataDir, "secrets", f);
          return statSync(p).isFile() && !readFileSync(p, "utf8").trim();
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return [];
  }
}

/** loge.yaml in one line: what support asks for first. Paths yes; passwords, domains and source names no. */
function describe(c: Config): string {
  const nas = c.storage.nas;
  const share = !nas
    ? ""
    : nas.type === "smb"
      ? ` on SMB //${nas.server}/${nas.share}`
      : ` on NFS ${nas.server}:${nas.export}`;
  const d = c.sources.debrid;
  return [
    `mode ${c.mode}`,
    `plugins ${c.plugins.join(", ")}`,
    `content ${c.content.join(", ") || "none"}`,
    `storage${share}: media ${c.storage.media}, downloads ${c.storage.downloads}, as uid ${c.storage.uid}:${c.storage.gid}`,
    `access ${c.access.mode}`,
    `transcoding ${c.hardware.transcode}`,
    `sources: ${d ? `debrid account (key file ${existsSync(d.keyFile) ? "present" : "missing"})` : "no debrid account"}, ${c.sources.indexers.length} indexers, ${c.sources.streamAddons.length} stream add-ons`,
  ].join("; ");
}

async function serviceCheck(
  svc: Service,
  ct: ContainerSummary | undefined,
  url: string | undefined,
  health: (url: string) => Promise<boolean>,
): Promise<DoctorCheck> {
  const name = `Service ${svc.id}`;
  const area = "services";
  if (!ct)
    return svc.optional
      ? { name, area, ok: true, detail: "no container: run Apply (Loge works without it)", fix: { kind: "apply" } }
      : { name, area, ok: false, detail: "no container: run Apply", fix: { kind: "apply" } };
  const bad: string[] = [];
  const good: string[] = [];
  // Apply when the container is not what loge.yaml asks for; a restart when it is, but stopped or not answering
  let outdated = false;
  const running = ct.State === "running";
  if (running) good.push("running");
  else bad.push(`not running (${ct.Status || ct.State}): see docker logs loge-${svc.id}`);
  if (ct.Labels["loge.spec-hash"] === specHash(svc)) good.push("matches loge.yaml");
  else {
    outdated = true;
    bad.push("differs from loge.yaml: run Apply");
  }
  const own = ownImageName(svc.spec.image);
  const short = ct.Image.replace(/^sha256:/, "").slice(0, 12);
  if (ct.Image === svc.spec.image)
    good.push(own ? `image of ${own}, the same as the controller's (${short})` : `image ${ct.Image}`);
  else if (own) good.push(`image of another Loge build (${short}), the controller runs ${own}`);
  // Docker lists the image by its ID once the tag points to a newer pull; the container was still made from that tag
  else if (/^(sha256:)?[0-9a-f]{12,64}$/.test(ct.Image))
    good.push(`image ${svc.spec.image} (an earlier pull of that tag, ${short})`);
  else {
    outdated = true;
    bad.push(`image ${ct.Image}, this Loge pins ${svc.spec.image}`);
  }
  if (running && svc.health) {
    if (!url) good.push("health not checked from here");
    else if (await health(url + svc.health)) good.push("health URL answers");
    else bad.push(`health URL does not answer (${url}${svc.health})`);
  }
  if (svc.optional && bad.length)
    return { name, area, ok: true, detail: `${bad.join("; ")} (Loge works without it)`, fix: { kind: "apply" } };
  const fix: Fix | undefined = !bad.length
    ? undefined
    : outdated
      ? { kind: "apply" }
      : { kind: "restart", service: svc.id };
  return { name, area, ok: !bad.length, detail: [...bad, ...good].join("; "), ...(fix ? { fix } : {}) };
}

/** The user's own containers Loge adopted: there, running, the right image, answering. Never compared to a spec. */
async function adoptedChecks(
  config: Config,
  all: ContainerSummary[],
  store: Store,
  where: Where,
  health: (url: string) => Promise<boolean>,
): Promise<DoctorCheck[]> {
  let found: ReturnType<typeof endpoints> = {};
  try {
    found = endpoints(store);
  } catch {} // a broken state.json is reported under "Last run"
  // The user's own container: Loge offers no restart or start for it, only the page where it is set up.
  const area = "services";
  const fix: Fix = { kind: "page", to: "/adopt" };
  return Promise.all(
    Object.entries(config.adopt ?? {}).map(async ([id, a]): Promise<DoctorCheck> => {
      const name = `Adopted ${id}`;
      const ct = all.find((c) => c.Names.includes(`/${a?.container}`));
      if (!a || !ct)
        return {
          name,
          area,
          ok: false,
          detail: `no container ${a?.container}: start it, or remove ${id} from Adopt`,
          fix,
        };
      if (ct.State !== "running")
        return {
          name,
          area,
          ok: false,
          detail: `${a.container} is ${ct.Status || ct.State}: Loge never starts it, start it yourself`,
          fix,
        };
      const kind = kindOf(ct.Image);
      if (kind && kind !== id)
        return {
          name,
          area,
          ok: false,
          detail: `${a.container} runs ${ct.Image}, not ${TITLES[id as keyof typeof TITLES]}`,
          fix,
        };
      const e = found[id as keyof typeof found];
      const what = `${a.container} (${ct.Image}), running; Loge leaves the container as it is`;
      if (!e) return { name, area, ok: false, detail: `${what}; not reached yet: run Apply`, fix: { kind: "apply" } };
      const base =
        where === "network"
          ? `http://${e.host}:${e.port}${e.urlBase}`
          : where === "host"
            ? `${e.hostUrl}${e.urlBase}`
            : "";
      if (!base) return { name, area, ok: true, unknown: true, detail: `${what}; health not checked from here` };
      const url = base + adoptedHealth(e.service);
      return (await health(url))
        ? { name, area, ok: true, detail: `${what}; health URL answers` }
        : { name, area, ok: false, detail: `${what}; health URL does not answer (${url})`, fix };
    }),
  );
}

/** The final test's check that a title plays: reported under "Playback test", not as a row of the last run. */
const PROBE = "probe title plays";

/** " on 2026-11-14 11:30 UTC (30 min ago)", or nothing for a time that does not parse. */
function whenOf(at: string, now: number): string {
  const t = Date.parse(at);
  return Number.isNaN(t) ? "" : ` on ${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC (${ago(now - t)})`;
}
const runName = (last: RunSummary) => (last.source === "cli" ? "apply from the command line" : last.kind);
/** Running the same kind again is what repeats the failed step. */
const rerun = (last: RunSummary): Fix => ({ kind: last.kind === "test" ? "test" : "apply" });

/** A failed step of the last run, in the area a person would look for it. */
function stepArea(r: { service: string; step: string }): Area {
  if (r.step === "debrid account" || r.step === "login for apps") return "accounts";
  if (r.service === "prowlarr" || r.service === "aiostreams" || r.step === "indexers") return "sources";
  if (r.step === "health" || r.step === "container") return "services";
  return "runs";
}

/**
 * `down`: the services that do not work right now. Their own row says so already, and gets the reason the last run found
 * instead of a second row for the same cause.
 */
function lastRunChecks(last: RunSummary | undefined, now: number, down: DoctorCheck[] = []): DoctorCheck[] {
  if (!last) return [{ name: "Last run", area: "runs", ok: true, detail: "no Apply or Test has been recorded yet" }];
  // the storage steps belong to "Storage", the playback probe to "Playback test"
  const steps = (last.results ?? []).filter((r) => {
    if (r.status !== "failed" || r.service === "storage") return false;
    const row = r.step === "health" && down.find((c) => !c.ok && c.name === `Service ${r.service}`);
    if (!row) return true;
    if (r.detail) row.detail += `. The last run said: ${r.detail}`;
    return false;
  });
  const tests = (last.checks ?? []).filter((c) => !c.ok && c.name !== PROBE);
  const failedAny =
    !!last.failed || (last.results ?? []).some((r) => r.status === "failed") || (last.checks ?? []).some((c) => !c.ok);
  return [
    {
      name: "Last run",
      area: "runs",
      ok: !failedAny,
      detail: `${runName(last)}${whenOf(last.at, now)}: ${last.failed ?? 0} failed, ${last.changed ?? 0} changed, took ${Math.round(last.seconds ?? 0)} s`,
      ...(failedAny ? { fix: rerun(last) } : {}),
    },
    ...steps.map(
      (r): DoctorCheck => ({
        name: `Last run: ${r.service} / ${r.step}`,
        area: stepArea(r),
        ok: false,
        detail: r.detail || "failed without a message",
        fix: rerun(last),
      }),
    ),
    ...tests.map(
      (c): DoctorCheck => ({
        name: `Last run: ${c.name}`,
        area: /source/.test(c.name) ? "sources" : "runs",
        ok: false,
        detail: c.detail,
        fix: rerun(last),
      }),
    ),
  ];
}

/** Jobs whose result says something about one area; the others keep the services running smoothly. */
const JOB_AREA: Record<string, Area> = { "debrid-account": "accounts", "download-health": "sources" };

/** The active jobs of loge.yaml; without a usable loge.yaml whatever state.json remembers, with no schedule to compare. */
function jobChecks(states: Record<string, JobState>, active: Job[] | undefined, now: number): DoctorCheck[] {
  return (active ? active.map((j) => j.id) : Object.keys(states)).map((id): DoctorCheck => {
    const name = `Job ${id}`;
    const area = JOB_AREA[id] ?? "runs";
    // only a job of loge.yaml can be run from the panel
    const fix: Fix | undefined = active ? { kind: "job", job: id } : undefined;
    const job = active?.find((j) => j.id === id);
    const every = job?.everyMinutes;
    const s = states[id];
    if (!s)
      return {
        name,
        area,
        ok: true,
        unknown: true,
        detail: `has not run yet${every ? ` (due every ${every} min)` : ""}`,
        ...(fix ? { fix } : {}),
      };
    const age = now - Date.parse(s.at);
    const text = `${s.status} ${ago(age)}${s.detail ? `: ${s.detail}` : ""}`;
    if (fromTheFuture(s.at, now))
      return {
        name,
        area,
        ok: false,
        detail: `${text}. That is in the future, so this server's clock was moved back since.${active ? " The job runs again within a minute or two while the panel runs." : ""}`,
        ...(fix ? { fix } : {}),
      };
    if (every && age > 3 * every * 60_000)
      return {
        name,
        area,
        ok: false,
        detail: `${text}. It is due every ${every} min: is the panel running?`,
        ...(fix ? { fix } : {}),
      };
    const ok = s.status !== "failed";
    const wait = ok || !job ? undefined : Math.max(1, Math.ceil((nextRun(job, s) - now) / 60_000));
    const detail = wait ? `${text.replace(/\.$/, "")}. Next try in ${wait} min while the panel runs` : text;
    return { name, area, ok, detail, ...(!ok && fix ? { fix } : {}) };
  });
}

const UPDATES: Fix = { kind: "page", to: "/updates" };
/** The check runs daily, so three days without one means that nothing runs it. */
const CHECK_STALE_MS = 3 * 24 * 3_600_000;
/** Sessions, certificates and jobs put up with less than this. */
const CLOCK_OFF_MS = 2 * 60_000;

/** What the last look for a new release found, and what it says about this server's clock. */
function releaseChecks(c: CheckResult | undefined, now: number): DoctorCheck[] {
  const area = "system";
  const release = { name: "Release check", area } as const;
  const clock = { name: "Clock", area } as const;
  if (!c)
    return [
      { ...release, ok: true, unknown: true, detail: "none yet: the panel looks a minute after its start, then daily" },
      { ...clock, ok: true, unknown: true, detail: "not compared yet: the release check does that" },
    ];
  const checked = `checked ${ago(now - Date.parse(c.at))}`;
  const newer = c.latest && cmpVersion(c.latest.version, versions.loge) > 0 ? c.latest.version : undefined;
  const found = newer ? `Loge ${newer} is out` : "no newer release";
  const stale = now - Date.parse(c.at) > CHECK_STALE_MS;
  const out: DoctorCheck[] = [
    c.error
      ? { ...release, ok: false, detail: `the last one failed (${checked}): ${c.error}`, fix: UPDATES }
      : stale
        ? { ...release, ok: false, detail: `${found}, but ${checked}. It is due daily: is the panel running?` }
        : { ...release, ok: true, detail: `${found} (${checked})` },
  ];
  const off = c.clockOffsetMs;
  const set = "Set the server's time, for example with NTP, then check for updates again on the Updates page";
  if (off !== undefined && Math.abs(off) >= CLOCK_OFF_MS)
    out.push({
      ...clock,
      ok: false,
      detail: `this server's clock was ${span(Math.abs(off))} ${off > 0 ? "behind" : "ahead"} (${checked}, against the image registry). Sign-ins, certificates and jobs can fail because of that. ${set}`,
      fix: UPDATES,
    });
  // a clock that is off by months gets no answer at all
  else if (/certificate (is not yet valid|has expired)/i.test(c.error ?? ""))
    out.push({
      ...clock,
      ok: false,
      detail: `probably wrong: to this server the registry's certificate is not valid now. It takes the time for ${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC. ${set}`,
      fix: UPDATES,
    });
  else if (off === undefined)
    out.push({ ...clock, ok: true, unknown: true, detail: `not compared: no answer with a date (${checked})` });
  else out.push({ ...clock, ok: true, detail: `right (${checked}, against the image registry)` });
  return out;
}

/** An update takes minutes; one that brings many services along takes longer. */
const STUCK_MS = 30 * 60_000;

/** How the last update or rollback ended, or whether one hangs. */
function planChecks(dataDir: string, now: number): DoctorCheck[] {
  const name = "Last update";
  const area = "system";
  const { plan: p, broken } = peekPlan(dataDir);
  const out: DoctorCheck[] = broken.map((path) => ({
    name: "Update files",
    area,
    ok: false,
    detail: `${path} cannot be read. The panel moves it aside and goes on without it; a rollback may not be offered then`,
  }));
  if (!p) {
    if (!broken.length) out.push({ name, area, ok: true, detail: "no update or rollback from the panel yet" });
    return out;
  }
  const what = `${p.kind} from Loge ${p.from} to ${p.to}`;
  const when = ago(now - Date.parse(p.done ?? p.at));
  if (p.status === "swapping" || p.status === "applying") {
    const stuck = now - Date.parse(p.at) > STUCK_MS;
    out.push({
      name,
      area,
      ok: !stuck,
      detail: `${what} is ${p.status === "swapping" ? "replacing Loge" : "bringing the services along"}, started ${when}${stuck ? ". That is unusually long: if the Updates page shows no progress, restart Loge's container" : ""}`,
      ...(stuck ? { fix: UPDATES } : {}),
    });
  } else if (p.status === "failed") {
    // history once another release runs, for example one that was installed by hand since
    const current = versions.loge === (p.swapped ? p.to : p.from);
    out.push({
      name,
      area,
      ok: !current,
      detail: `${what} failed ${when}: ${p.detail || "no reason noted"}${current ? "" : ` (Loge ${versions.loge} runs now)`}`,
      ...(current ? { fix: UPDATES } : {}),
    });
  } else out.push({ name, area, ok: true, detail: `${what} done ${when}` });
  return out;
}

/** A failed storage step that is about who may write: a folder's owner or mode, a share's rights. */
const PERMISSION = /permission|denied|EACCES|EPERM|cannot (write|create)|read-only/i;

const LOOK_MS = 20_000;

/** Whether the folders of the last Apply are still there, and Loge's containers see them. Nothing is made or changed. */
async function storageNow(
  config: Config,
  store: Pick<Store, "get">,
  docker: ReadDocker | undefined,
): Promise<string | undefined> {
  const known = store.get(FOLDERS_KEY);
  if (!known || !docker?.hasImage || !docker.runOnce || !docker.exec || !docker.listVolumes) return undefined;
  const why = await storageGone(docker as Docker, config, known);
  if (why) return why;
  const running = (await docker.listContainers("loge.managed=true")).flatMap((x): [string, string][] => {
    const service = x.Labels["loge.service"];
    return service && x.State === "running" ? [[service, x.Id]] : [];
  });
  const blind = await blindContainers(docker as Docker, config, new Map(running));
  return blind.length
    ? `The folder is fine, but ${blind.join(", ")} started before its disk was mounted and still ${blind.length === 1 ? "sees" : "see"} an empty one: Apply starts ${blind.length === 1 ? "it" : "them"} again`
    : undefined;
}

/**
 * Where the media and downloads are and whether the last run could write there. Doctor does not test writing itself (that
 * would write to the user's folders): the Storage page's check does, when the person asks for it.
 */
async function storageCheck(
  config: Config,
  store: Pick<Store, "get">,
  last: RunSummary | undefined,
  docker: ReadDocker | undefined,
  now: number,
): Promise<DoctorCheck> {
  const name = "Storage";
  const st = config.storage;
  const nas = st.nas;
  const share = !nas
    ? ""
    : nas.type === "smb"
      ? ` on SMB //${nas.server}/${nas.share}`
      : ` on NFS ${nas.server}:${nas.export}`;
  const where = `media ${st.media}, downloads ${st.downloads}${share}, written as uid ${st.uid}:${st.gid}`;
  // a share the host has mounted can hang for minutes; after any other error the last run has to do
  const hangs = `The folder did not answer within ${LOOK_MS / 1000} s: is its disk or NAS reachable?`;
  const wrong = await within(storageNow(config, store, docker), LOOK_MS, hangs).catch((e: Error) =>
    e.message === hangs ? hangs : undefined,
  );
  if (wrong)
    return { name, area: "storage", ok: false, detail: `${where}. ${wrong}`, fix: { kind: "page", to: "/storage" } };
  const rows = (last?.results ?? []).filter((r) => r.service === "storage");
  const bad = rows.find((r) => r.status === "failed");
  if (last && bad)
    return {
      name,
      area: PERMISSION.test(bad.detail ?? "") ? "permissions" : "storage",
      ok: false,
      detail: `${where}. The ${runName(last)}${whenOf(last.at, now)} failed at ${bad.step}: ${bad.detail || "no message"}`,
      fix: { kind: "page", to: "/storage" },
    };
  if (!last || !rows.length)
    return {
      name,
      area: "storage",
      ok: true,
      unknown: true,
      detail: `${where}. Not written to yet: Apply, or the check on the Storage page, tests it`,
      fix: { kind: "page", to: "/storage" },
    };
  // A NAS is mounted through Docker volumes, which Apply creates; one that has gone leaves the services without media.
  if (nas && docker?.listVolumes) {
    try {
      const have = new Set((await docker.listVolumes("loge.nas=true")).map((v) => v.Name));
      const missing = nasVolumesFor(config).filter((v) => !have.has(v.name));
      if (missing.length)
        return {
          name,
          area: "storage",
          ok: false,
          detail: `${where}. The Docker volume${missing.length === 1 ? "" : "s"} for the share (${missing.map((v) => v.name).join(", ")}) ${missing.length === 1 ? "is" : "are"} missing: Apply creates ${missing.length === 1 ? "it" : "them"}`,
          fix: { kind: "apply" },
        };
    } catch {} // not readable: the run's own result below still says something
  }
  const warning = rows.map((r) => r.detail ?? "").find((d) => d.startsWith("warning: "));
  return {
    name,
    area: "storage",
    ok: true,
    detail: `${where}. The ${runName(last)}${whenOf(last.at, now)} could write there${warning ? `; ${warning}` : ""}`,
  };
}

/** Whether there is something to find and play: a source for every way Loge gets films and series. Counts, no names. */
function sourcesCheck(config: Config): DoctorCheck | undefined {
  const streaming = config.plugins.includes("streaming");
  const downloads = config.plugins.includes("downloads");
  if (!config.content.length || (!streaming && !downloads)) return undefined;
  const s = config.sources;
  // with the user's own Sonarr or Radarr and no Prowlarr adopted, the indexers are theirs (see picksIndexers in the UI)
  const ownIndexers = !!(config.adopt?.sonarr || config.adopt?.radarr) && !config.adopt?.prowlarr;
  const bad: string[] = [];
  if (s.debrid && !existsSync(s.debrid.keyFile))
    bad.push("the debrid account's key file is missing: enter the key again");
  // no source is a choice (Sources, "Continue without a source"), so it is said, not wrong
  const noAddon = streaming && !s.streamAddons.length;
  const noIndexer = downloads && !ownIndexers && !s.indexers.length;
  const none = [
    ...(noAddon ? ["no stream add-on is picked, so nothing streams"] : []),
    ...(noIndexer ? ["no indexer is picked, so downloads and requests find nothing"] : []),
  ];
  const counts = [
    downloads ? (ownIndexers ? "indexers in your own Sonarr or Radarr" : `${s.indexers.length} indexers`) : "",
    streaming ? `${s.streamAddons.length} stream add-ons` : "",
    s.debrid ? "a debrid account" : "no debrid account",
  ]
    .filter(Boolean)
    .join(", ");
  return bad.length
    ? {
        name: "Sources",
        area: "sources",
        ok: false,
        detail: `${bad.join("; ")}. Set up: ${counts}`,
        fix: { kind: "page", to: "/sources" },
      }
    : {
        name: "Sources",
        area: "sources",
        ok: true,
        detail: none.length ? `${none.join("; ")}. Set up: ${counts}. You can add one on Sources` : counts,
      };
}

/** The login Loge gives the services (TV and phone apps). Its value is never read here, only whether it is in place. */
function appsLoginCheck(config: Config, store: Store): DoctorCheck {
  const name = "Login for apps";
  let legacy = false;
  try {
    legacy = new Secrets(store, config).legacyPassword() !== undefined;
  } catch {} // an unreadable secret is reported under "Secret files"
  return legacy
    ? {
        name,
        area: "accounts",
        ok: false,
        detail:
          "this install is from 0.2.1 or older: the services still have your Loge password. Apply gives them a login of their own; apps that are signed in stay signed in",
        fix: { kind: "apply" },
      }
    : {
        name,
        area: "accounts",
        ok: true,
        detail: `user ${config.admin.user}, with a password of its own (shown under Services, Logins)`,
      };
}

/** Whether a title played in the final test. Doctor does not play one itself: the final test does, when asked for. */
function playbackCheck(config: Config, last: RunSummary | undefined, now: number): DoctorCheck {
  const name = "Playback test";
  const area = "playback";
  if (!config.plugins.includes("streaming"))
    return {
      name,
      area,
      ok: true,
      detail: "streaming is off: the final test only checks the services, it plays nothing",
    };
  if (!config.sources.streamAddons.length)
    return { name, area, ok: true, detail: "no stream add-on is picked yet: the final test plays nothing" };
  const probe = last?.checks?.find((c) => c.name === PROBE);
  if (last && probe)
    return probe.ok
      ? { name, area, ok: true, detail: `a title played in the final test${whenOf(last.at, now)}: ${probe.detail}` }
      : {
          name,
          area,
          ok: false,
          detail: `no title played in the final test${whenOf(last.at, now)}: ${probe.detail}`,
          fix: { kind: "test" },
        };
  return {
    name,
    area,
    ok: true,
    unknown: true,
    detail: last
      ? `not tested since the ${runName(last)}${whenOf(last.at, now)}: the final test plays a public-domain title`
      : "no final test yet: it plays a public-domain title",
    fix: { kind: "test" },
  };
}

// ------------------------------------------------------------------ small helpers

const nameOf = (c: ContainerSummary) => (c.Names[0] ?? c.Id.slice(0, 12)).replace(/^\//, "");

/** The container reconcile() takes for a service: labelled by Loge and named loge-<id>. */
const ownContainer = (all: ContainerSummary[], svc: Service) =>
  all.find((c) => c.Labels["loge.managed"] === "true" && c.Names.includes(`/loge-${svc.id}`));

/** Behind Loge's Caddy every service but the *arr apps still answers on its LAN port; those want the Loge session. */
const openPort = (svc: Service) => (FRONT[svc.id] && FRONT[svc.id] !== "session" ? svc.lanPort : undefined);

/** The host ports a service publishes (as containerSpec binds them). */
const hostPorts = (svc: Service) => [
  ...(svc.hostPort && svc.port ? [svc.hostPort] : []),
  ...Object.keys(svc.ports ?? {}).map((p) => Number(p.slice(p.lastIndexOf(":") + 1))),
];

const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(bytes < 10 * 2 ** 30 ? 1 : 0)} GB`;

/** "4 min ago"; "3 h from now" for a time saved while the clock was ahead. */
function ago(ms: number): string {
  if (Number.isNaN(ms)) return "at an unknown time";
  return Math.abs(ms) < 30_000 ? "just now" : `${span(Math.abs(ms))} ${ms < 0 ? "from now" : "ago"}`;
}

function span(ms: number): string {
  const min = Math.round(ms / 60_000);
  const h = Math.round(min / 60);
  return min < 120 ? `${min} min` : h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}

// ------------------------------------------------------------------ the support report

/**
 * Words that name a kind of thing, not a person or a place: a container or share called like this stays readable (a
 * container named "jellyfin" would otherwise turn the image jellyfin/jellyfin into placeholders).
 */
const GENERIC = new Set([
  ...Object.keys(versions.images),
  ...["loge", "admin", "media", "downloads", "movies", "series", "anime", "books", "audiobooks", "music", "data"],
  ...["share", "shared", "public", "nas", "home", "docker", "server", "plex", "emby", "seerr", "jellyseerr"],
]);

/**
 * Names that say who or where someone is, from loge.yaml: the NAS and its share and login, the domain and e-mail address,
 * the panel's user, the household's profiles, private folders, the user's own container names, the sources. Each comes with the placeholder that replaces it.
 */
function privateTerms(
  config: Config | undefined,
  extra: [string | undefined, string][],
  people: string[],
  folders: string[],
): [string, string][] {
  const out: [string, string][] = [];
  // shorter names would match inside ordinary words; a short share is still caught where it stands (see sanitize)
  const take = (v: string | undefined, as: string) => {
    const t = v?.trim();
    if (t && t.length >= 3 && !GENERIC.has(t.toLowerCase())) out.push([t, as]);
  };
  if (config) {
    const nas = config.storage.nas;
    if (nas) {
      take(nas.server, "<nas>");
      if (nas.type === "smb") {
        take(nas.share.replace(/^\/+|\/+$/g, ""), "<share>");
        take(nas.user, "<nas user>");
        take(nas.domain, "<nas domain>");
      } else take(nas.export.replace(/\/+$/, ""), "<export>");
    }
    take(config.access.domain, "<domain>");
    take(config.access.email, "<email>");
    for (const r of config.access.remote) take(r, "<address>");
    take(config.admin.user, "<user>");
    for (const [id, a] of Object.entries(config.adopt ?? {})) take(a?.container, `<your ${id} container>`);
    take(config.sources.debrid?.provider, "<debrid service>");
    for (const i of config.sources.indexers) take(typeof i === "string" ? i : i.name, "<indexer>");
    for (const a of config.sources.streamAddons) take(typeof a === "string" ? a : a.type, "<add-on>");
  }
  for (const [v, as] of extra) take(v, as);
  for (const p of people) {
    // the report has single spaces; one letter alone would match too much
    const name = p.trim().replace(/\s+/g, " ");
    if (name.length === 2) out.push([name, "<profile>"]);
    else take(name, "<profile>");
  }
  for (const f of folders) out.push(...folderTerms(f));
  // longest first, so a name inside a longer one is not replaced first
  return out.sort((a, b) => b[0].length - a[0].length);
}

/** loge.yaml as it stands, for one that does not pass the checks: its error message can name a profile, too. */
function rawYaml(path: string): unknown {
  try {
    return parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** The names of the household and the folders the checks may show. `yaml` may be a loge.yaml that is not valid. */
function personal(yaml: unknown, last: RunSummary | undefined, dockerRoot: string | undefined) {
  const y = yaml as
    | { profiles?: unknown; storage?: { media?: unknown; downloads?: unknown } | null }
    | null
    | undefined;
  const text = (v: unknown) => (typeof v === "string" ? [v] : []);
  const people = Array.isArray(y?.profiles) ? y.profiles.flatMap((p) => text(p?.name)) : [];
  // The names in a failed household step (src/wire/household.ts) may have left loge.yaml since that run.
  for (const r of last?.results ?? []) {
    if (r.step !== "household profiles") continue;
    const m =
      /already has a user (.+) that Loge did not make: pick another name for (.+)$/.exec(r.detail ?? "") ??
      /Seerr did not take (.+) over from Jellyfin/.exec(r.detail ?? "");
    people.push(...(m?.slice(1) ?? []));
  }
  return { people, folders: [y?.storage?.media, y?.storage?.downloads, dockerRoot].flatMap(text) };
}

/** Folders that many systems have, next to the GENERIC words: they say where a path is, not whose it is. */
const COMMON_FOLDER =
  /^(srv|mnt|opt|var|lib|usr|tmp|run|home|users|volumes|volume(usb|sata)?\d+|user|disk\d+|cache|appdata|storage|[a-z]:)$/i;

/** A path with every folder replaced that is neither common nor GENERIC: /srv/dora/media → /srv/<folder>/media. */
function maskFolders(path: string): string {
  let parent = "";
  return path.replace(/[^\\/]+/g, (f) => {
    const own = /^(home|users)$/i.test(parent);
    parent = f;
    if (/^<.*>$/.test(f)) return f;
    if (own) return "<user>";
    return COMMON_FOLDER.test(f) || GENERIC.has(f.toLowerCase()) ? f : "<folder>";
  });
}

/** Every part of `path` that ends in a private folder: whatever lies in that folder is then covered, too. */
function folderTerms(path: string): [string, string][] {
  return [...path.replace(/\s+/g, " ").matchAll(/[^\\/]+/g)].flatMap((m): [string, string][] => {
    const upTo = m.input.slice(0, m.index + m[0].length);
    const masked = maskFolders(upTo);
    return masked.endsWith(">") ? [[upTo, masked]] : [];
  });
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** An IPv6 address (with "::", or at least four groups), not a time like 12:00:00 or an image tag. */
function ipv6(m: string): string {
  const core = m.split("%")[0] ?? "";
  if (core === "::1" || core === "::") return m;
  const groups = core.split(":");
  const hex = groups.every((g) => /^[0-9a-f]{0,4}$/i.test(g) || /^\d{1,3}(\.\d{1,3}){3}$/.test(g));
  return hex && (core.includes("::") || groups.length >= 4) ? "<ip>" : m;
}

/**
 * Replace private names and addresses: the `terms` from loge.yaml, and by their form e-mail addresses, logins in URLs,
 * LAN and tailnet host names, IP addresses and home folders. Loopback addresses, service and image names stay: support
 * needs them.
 */
export function sanitize(text: string, terms: [string, string][]): string {
  let t = text
    // a login or token inside a URL
    .replace(/(\/\/)[^\s/@]+@/g, "$1***@")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "<email>");
  // a name of two letters only as it is written: "An" is a name, "an" is not
  for (const [v, as] of terms)
    t = t.replace(new RegExp(`(?<![\\w-])${escapeRe(v)}(?![\\w-])`, v.length > 2 ? "gi" : "g"), as);
  return (
    t
      // a share or export too short to be a term, where it stands next to the NAS
      .replace(/(\/\/<nas>\/)(?!<share>)[^\s/;,)]+/g, "$1<share>")
      .replace(/(NFS <nas>:)(?!<export>)\/[^\s;,)]*/g, "$1<export>")
      .replace(/\b[\w-]+(\.[\w-]+)*\.ts\.net\b/gi, "<tailnet name>")
      .replace(
        /\b[\w-]+(\.[\w-]+)*\.(home\.arpa|fritz\.box|lan|local|localdomain|home|internal|intranet)\b/gi,
        "<hostname>",
      )
      // IPv4 except loopback and 0.0.0.0; not a version after an image's colon
      .replace(/(?<![\w.:-])(\d{1,3})\.\d{1,3}\.\d{1,3}\.\d{1,3}(?!\w|\.\d)/g, (m, a) =>
        a === "127" || m === "0.0.0.0" ? m : "<ip>",
      )
      .replace(
        /(?<![\w:.])(?=[0-9a-f]*:[0-9a-f]*:)[0-9a-f:]+(?:\.\d{1,3}){0,3}(?:%[\w-]+(?:\.[\w-]+)*)?(?![\w:])/gi,
        ipv6,
      )
      .replace(/\/(home|Users)\/[^/\s]+/g, "/$1/<user>")
      // folders of a run from before loge.yaml changed; /media and /data are left out, the services have those inside
      .replace(/(?<![\w.>-])\/(?:srv|mnt|volumes|volume(?:usb|sata)?\d+)(?:\/[^\s/"'`,;:()]+)+/gi, maskFolders)
      .replace(/\b([A-Za-z]:\\Users\\)[^\\\s]+/g, "$1<user>")
  );
}

/**
 * The checks as text to paste into an issue or a support chat: grouped by area, failed first, each with the action the
 * panel offers. Keys and passwords are already out (scrub); here the names of servers, shares, users, containers,
 * sources and addresses, the profiles and private folders are replaced too.
 */
export function supportReport(
  checks: DoctorCheck[],
  o: {
    now?: number;
    config?: Config;
    extra?: [string | undefined, string][];
    people?: string[];
    folders?: string[];
  } = {},
): string {
  const terms = privateTerms(o.config, o.extra ?? [], o.people ?? [], o.folders ?? []);
  const failed = checks.filter((c) => !c.ok).length;
  const at = new Date(o.now ?? Date.now()).toISOString().slice(0, 16).replace("T", " ");
  const lines = [
    "Loge support report",
    `Loge ${versions.loge}, ${at} UTC: ${failed ? `${failed} of ${checks.length} checks failed` : `all ${checks.length} checks ok`}`,
  ];
  for (const a of AREAS) {
    const mine = checks.filter((c) => c.area === a.id).sort((x, y) => Number(x.ok) - Number(y.ok));
    if (!mine.length) continue;
    lines.push("", `## ${a.title}`);
    for (const c of mine) {
      const status = !c.ok ? "FAILED" : c.unknown ? "open" : "ok";
      lines.push(`[${status}] ${c.name}: ${c.detail.replace(/\s+/g, " ").trim()}`);
      if (!c.ok && c.fix) lines.push(`         panel offers: ${fixLabel(c.fix)}`);
    }
  }
  lines.push(
    "",
    "Made by Loge Doctor; nothing was changed. Keys and passwords are left out; servers, shares, domains, users, profiles, private folders, your own containers, sources and addresses are replaced by placeholders.",
  );
  return sanitize(lines.join("\n"), terms);
}
