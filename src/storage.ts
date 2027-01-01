// Storage: NAS volumes, folders, and the write test as the chosen uid:gid (the most common setup error). Also the file
// browser for host paths, through a helper that mounts / read-only and runs a fixed command.
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { versions } from "./catalog.ts";
import { type Config, downloadsAdopted, nasVolume, redactMountError, storageLayout } from "./config.ts";
import { type Docker, DockerError, onSynology } from "./docker.ts";
import { sleep } from "./http.ts";
import { pullProblem } from "./offline.ts";
import { arrApps, DOWNLOAD_CATEGORY, META } from "./plugins/meta.ts";
import type { PullProgress } from "./progress.ts";

export interface StorageCheck {
  ok: boolean;
  /** what was checked, in order, for the panel */
  lines: { ok: boolean; text: string }[];
  hardlinks?: boolean;
  error?: string;
  /**
   * Library folders (Movies, TV) that were on the share with files in them before this check, when the media folder is
   * the top of the share: they may be somebody else's library. See `sharedRootWarning`.
   */
  existing?: string[];
  /**
   * Folders on this host that had files in them and another owner than the services' uid:gid. Loge leaves their owner
   * alone (paths as on the host). See `foreignOwnerWarning`.
   */
  foreign?: { path: string; owner: string }[];
  /** The folders of the last Apply are no longer there; nothing was made. */
  gone?: true;
  /** Folders for media or downloads that were not there at all before this check (as on the host or the NAS). */
  absent?: string[];
  /** A video in the media folder that is in none of Loge's folders (as on the host or the NAS). See `looseWarning`. */
  loose?: string;
  /** What an Apply keeps of a check that passed, for the next one. See `gone`. */
  folders?: Folders;
}

/**
 * state.json: the folders the last Apply used. A disk that is not mounted leaves an empty folder, or none, and Docker
 * makes a missing one when it starts a container: only that Loge's own folders are no longer in it tells the two apart.
 * Kept here and not as a file on the disk, which would lie among the user's films, and which a tidy person deletes.
 */
export const FOLDERS_KEY = "storage.folders";
export interface Folders {
  /** as on this host or on the NAS; another path is another storage and starts anew */
  media: string;
  /** only when it is not below the media folder */
  downloads?: string;
  /** paths in the containers: the libraries, or the downloads folder where there is none */
  own: string[];
  /** there were files in them */
  files: boolean;
}

/** The media (or downloads) folder has none of what the last Apply left there. `own`: relative to it. */
function goneText(path: string, own: string[]): string {
  const lost = own.length
    ? `has lost the folders of the last Apply (${own.join(", ")})`
    : "is empty since the last Apply";
  const again = `${path.replace(/\/+$/, "")}/${own[0] ?? DOWNLOAD_CATEGORY.radarr}`;
  return `${path} ${lost}. Mount the disk or share it is on, then run Apply again: Loge makes nothing in its place. If you emptied it on purpose, make the folder ${again} yourself, and Loge goes on with it.`;
}

/** For a storage test: Loge makes the folder, which is wrong only when there should be one already. */
export function absentWarning(r: Pick<StorageCheck, "absent">): string | undefined {
  const a = r.absent;
  if (!a?.length) return undefined;
  const one = a.length === 1;
  return `${a.join(" and ")} ${one ? "is" : "are"} not there yet; Apply makes ${one ? "it" : "them"}, empty. If you have films there already, check the spelling, and that the disk is mounted.`;
}

/** What Jellyfin plays as a film or an episode; other files alone (notes, pictures) are no library. */
export const VIDEO =
  /\.(3gp|asf|avi|divx|flv|iso|m2ts|m4v|mk3d|mkv|mov|mp4|mpe?g|mts|ogm|ogv|strm|ts|vob|webm|wmv|wtv)$/i;

/** For a storage test: films somebody already has, where Loge does not look for them. */
export function looseWarning(c: Config, r: Pick<StorageCheck, "loose">): string | undefined {
  if (!r.loose) return undefined;
  const at = (folder: string) => `${c.storage.media.replace(/\/+$/, "")}/${folder}`;
  const apps = arrApps(c.content);
  const to = [
    ...(apps.includes("radarr") ? [`films in ${at("Movies")}`] : []),
    ...(apps.includes("sonarr") ? [`series in ${at("TV")}`] : []),
  ];
  return `Loge looks for ${to.join(" and ")} only, and there are videos elsewhere in the media folder, for example ${r.loose}. Move what Loge should show.`;
}

/** Marks a storage whose library folders Loge has used in a run: from then on what is in them is (also) Loge's. */
export const STORAGE_KNOWN_KEY = "storage.known";
/** What identifies a NAS storage for that mark: the share and login (the Docker volume of its top folder). */
export const storageKey = (c: Config): string | undefined =>
  c.storage.nas ? nasVolume(c, "/", "media").name : undefined;

/**
 * The warning for a media folder that is the top of a share which already holds Movies or TV with files: Loge would
 * take them for its own library. Undefined when there is nothing to warn about, or once Loge has run on this storage.
 */
export function sharedRootWarning(
  c: Config,
  r: Pick<StorageCheck, "existing">,
  known: string | undefined,
): string | undefined {
  if (!r.existing?.length || !c.storage.nas || known === storageKey(c)) return undefined;
  const where = c.storage.nas.type === "smb" ? `share ${c.storage.nas.share}` : `export ${c.storage.nas.export}`;
  return `The media folder is the top of the ${where}, which already has ${r.existing.join(" and ")} with files in ${r.existing.length === 1 ? "it" : "them"}. Loge will use ${r.existing.length === 1 ? "that folder" : "those folders"} as its own library: Jellyfin shows what is in there, and Radarr and Sonarr manage, rename and delete there. If the files belong to another setup, give Loge a folder of its own on the share instead, for example /loge.`;
}

/** An empty folder of Loge's own next to what is there: the way out when the media folder is somebody's library. */
const ownFolder = (c: Config) => `${c.storage.media.replace(/\/+$/, "")}/loge`;

/**
 * The owner Loge could run as to work with those folders: the one owner they all share. None when they differ, when
 * the owner could not be read, or when it is root (services do not run as root).
 */
export function suggestedOwner(r: Pick<StorageCheck, "foreign">): string | null {
  const owners = [...new Set((r.foreign ?? []).map((x) => x.owner))];
  const o = owners.length === 1 ? owners[0] : undefined;
  return o && /^\d+:\d+$/.test(o) && !o.startsWith("0:") ? o : null;
}

const ownerText = (owners: string[]) =>
  owners.map((o) => (o === "?:?" ? "an owner Loge could not read" : o)).join(" and ");

/**
 * On a Synology, DSM's permissions of the shared folder (ACLs) decide who may write, and a chown does not change them.
 * What works: the services run as a DSM user who may write there.
 */
const SYNOLOGY_ADVICE =
  "On a Synology the shared folder's permissions decide, not the folder's owner, so chown does not help. Run the services as a DSM user with Read/Write permission on this shared folder (Control Panel → Shared Folder → Edit → Permissions): put that user's uid and gid under Advanced. `id <user>` over SSH shows them; the first user made on a Synology is often 1026, group 100.";

/** What to do about folders that keep their owner: run as that owner where that is possible, or change it by hand. */
function ownerAdvice(c: Config, r: Pick<StorageCheck, "foreign">, synology: boolean): string {
  const own = `${c.storage.uid}:${c.storage.gid}`;
  const as = suggestedOwner(r);
  if (synology)
    return as
      ? `If these are your files, run Loge as ${as} (user and group under Advanced). ${SYNOLOGY_ADVICE}`
      : `If these are your files: ${SYNOLOGY_ADVICE}`;
  const chown = `sudo chown -R ${own} <folder> on the host`;
  return as
    ? `If these are your files, run Loge as ${as} (user and group under Advanced), or change their owner yourself: ${chown}.`
    : `If these are your files, change their owner yourself: ${chown}.`;
}

/**
 * The note for folders on this host that already have files and another owner: Loge uses them without changing their
 * owner, and what Loge adds belongs to the services' user. Undefined when there is none. `synology`: Loge runs on one.
 */
export function foreignOwnerWarning(c: Config, r: Pick<StorageCheck, "foreign">, synology = false): string | undefined {
  const f = r.foreign;
  if (!f?.length) return undefined;
  const own = `${c.storage.uid}:${c.storage.gid}`;
  const one = f.length === 1;
  const owners = [...new Set(f.map((x) => x.owner))];
  return `${f.map((x) => x.path).join(" and ")} already ${one ? "has" : "have"} files and ${one ? "belongs" : "belong"} to ${ownerText(owners)}. Loge leaves ${one ? "its" : "their"} owner as it is and uses ${one ? "the folder" : "the folders"} as its library: Jellyfin shows what is in there, Radarr and Sonarr manage, rename and delete there, and what Loge adds belongs to ${own}. ${ownerAdvice(c, r, synology)} If they belong to another setup, give Loge an empty folder of its own instead, for example ${ownFolder(c)}.`;
}

/** A path inside the helper container as a person knows it: on this host, or on the NAS. */
function shownPath(c: Config, mounts: string[]): (p: string) => string {
  const media = c.storage.media.replace(/\/+$/, "");
  const dl = c.storage.downloads.replace(/\/+$/, "");
  const nas = c.storage.nas;
  const at = nas ? (nas.type === "smb" ? `//${nas.server}/${nas.share}` : `${nas.server}:${nas.export}`) : "";
  // the mounts are /media, and /downloads when the downloads folder is not below the media folder
  const roots =
    mounts.length === 1
      ? [["/media", media]]
      : [
          ["/media", media],
          ["/downloads", dl],
        ];
  return (p) => {
    for (const [inside, outside] of roots as [string, string][])
      if (p === inside || p.startsWith(`${inside}/`))
        return `${at.replace(/\/+$/, "")}${outside}${p.slice(inside.length)}` || "/";
    return p;
  };
}

const helper = () => versions.images.helper as string;

/** For a script: `new DIR` says which folders `mkdir -p DIR` is about to make. */
const SAY_NEW = 'new() { p=$1; while [ "$p" != / ] && [ ! -d "$p" ]; do echo "NEW $p"; p=$(dirname "$p"); done; }; ';
/** The folders such a script made, deepest first, and what else it said. */
function splitNew(output: string): { made: string[]; rest: string } {
  const lines = output.split("\n");
  const made = lines.filter((l) => l.startsWith("NEW ")).map((l) => l.slice(4));
  return { made: deepestFirst(made), rest: lines.filter((l) => !l.startsWith("NEW ")).join("\n") };
}
const deepestFirst = (dirs: string[]) => [...new Set(dirs)].sort((a, b) => b.split("/").length - a.split("/").length);

const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

interface Seen {
  /** mounts whose folder on the host (or the NAS) does not exist */
  absent: string[];
  /** which of the folders in `own` exist */
  have: Set<string>;
  /** there are files in `own` */
  files: boolean;
  /** mounts that hold nothing and are root's, as Docker makes them */
  bare: string[];
  /** mounts the services' user may not look into, or that gave no whole answer: nothing is known about them */
  closed: string[];
}

/** What is there before a check makes anything. Looks as the services' user: root may see nothing on a NAS. */
async function lookAt(
  docker: Pick<Docker, "runOnce">,
  c: Config,
  own: string[],
  { files = true, timeoutMs = 60_000 } = {},
): Promise<Seen> {
  const seen: Seen = { absent: [], have: new Set(), files: false, bare: [], closed: [] };
  const local = !c.storage.nas;
  for (const m of storageLayout(c).mounts) {
    const at = m.slice(m.lastIndexOf(":") + 1);
    const here = own.filter((d) => d === at || d.startsWith(`${at}/`));
    const script = [
      `cd ${q(at)} 2>/dev/null && ls -A . >/dev/null 2>&1 || exit 4`,
      `[ -z "$(ls -A .)" ] && [ "$(stat -c %u .)" = 0 ] && echo BARE`,
      ...here.map((d) => `[ -d ${q(d)} ] && echo ${q(`HAVE ${d}`)}`),
      ...(files ? here : []).map(
        (d) => `[ -n "$(find ${q(d)} ! -type d ! -name '.loge-*' 2>/dev/null | head -n 1)" ] && echo FILES`,
      ),
      "echo SEEN",
    ].join("; ");
    try {
      const user = `${c.storage.uid}:${c.storage.gid}`;
      const r = await docker.runOnce(helper(), ["sh", "-c", script], [m], "none", user, timeoutMs, {
        mustExist: local,
      });
      const lines = r.output.split("\n");
      // refused, or a helper that was stopped half way: half an answer must not pass for a missing folder
      if (r.code !== 0 || !lines.includes("SEEN")) {
        seen.closed.push(at);
        continue;
      }
      if (lines.includes("BARE")) seen.bare.push(at);
      if (lines.includes("FILES")) seen.files = true;
      for (const l of lines) if (l.startsWith("HAVE ")) seen.have.add(l.slice(5));
    } catch (e) {
      const msg = (e as Error).message;
      if (local ? !missingFolder(msg) : !isMissingMountPath(msg)) throw e;
      seen.absent.push(at);
    }
  }
  return seen;
}

/** Why `before` cannot be the storage `known` describes, or undefined; also when `known` is about other folders. */
function gone(known: Folders | undefined, now: Folders, before: Seen): string | undefined {
  if (!known) return undefined;
  if (known.media === now.media && !before.closed.includes("/media") && !known.own.some((d) => before.have.has(d)))
    return goneText(
      now.media,
      known.own.map((d) => posix.relative("/media", d)),
    );
  if (!known.downloads || known.downloads !== now.downloads) return undefined;
  // nothing is asked of the folders in it: people and download clients clear them away
  return before.absent.includes("/downloads") || before.bare.includes("/downloads")
    ? goneText(now.downloads, [])
    : undefined;
}

const isFolders = (v: unknown): v is Folders =>
  !!v && typeof (v as Folders).media === "string" && Array.isArray((v as Folders).own) && (v as Folders).own.length > 0;

/** For doctor: the same question, and nothing is made or changed. Undefined when all is well or nothing is known. */
export async function storageGone(
  docker: Pick<Docker, "runOnce" | "hasImage" | "listVolumes">,
  c: Config,
  stored: unknown,
): Promise<string | undefined> {
  if (!isFolders(stored) || !(await docker.hasImage(helper()))) return undefined;
  if (c.storage.nas) {
    // Docker would make a missing volume, empty and on this host
    const have = new Set((await docker.listVolumes("loge.nas=true")).map((v) => v.Name));
    if (nasVolumesFor(c).some((v) => !have.has(v.name))) return undefined;
  }
  const shown = shownPath(c, storageLayout(c).mounts);
  const now = { ...stored, media: shown("/media"), downloads: shown("/downloads") };
  return gone(stored, now, await lookAt(docker, c, stored.own, { files: false, timeoutMs: 15_000 }));
}

/**
 * Which of these running containers (service → id) see an empty media folder. One that started before the disk was
 * mounted keeps the folder that was there then, whatever is mounted on it later. Only to be asked when the folder is not
 * empty.
 */
export async function blindContainers(
  docker: Pick<Docker, "exec">,
  c: Config,
  ids: ReadonlyMap<string, string>,
): Promise<string[]> {
  if (c.storage.nas) return []; // a volume, which Docker mounts for each start and does not start without
  // an error is no answer: then `ls` says something, too
  const look = 'grep -q " /media " /proc/mounts && [ -z "$(ls -A /media 2>&1)" ] && echo EMPTY';
  const blind = await Promise.all(
    [...ids].map(async ([service, id]) => {
      const r = await docker.exec(id, ["sh", "-c", look]).catch(() => undefined);
      return r?.output.trim() === "EMPTY" ? [service] : [];
    }),
  );
  return blind.flat();
}

/** The nearest folder above `path` that is there on this host. */
async function existingAbove(docker: Docker, path: string): Promise<string> {
  let p = posix.dirname(path);
  for (; p !== "/"; p = posix.dirname(p)) {
    try {
      await docker.runOnce(helper(), ["true"], [`${p}:/at`], "none", undefined, 60_000, { mustExist: true });
      break;
    } catch (e) {
      if (!missingFolder((e as Error).message)) throw e;
    }
  }
  return p;
}

/** What a failed pull means: worth another try, Docker Hub's limit for pulls without a login, or nothing a retry changes. */
export function pullErrorKind(message: string): "transient" | "rate-limit" | "final" {
  if (/pull rate limit|increase-rate-limit/i.test(message)) return "rate-limit";
  return /manifest unknown|not found|no matching manifest|invalid reference|unauthorized|denied|forbidden|no space left/i.test(
    message,
  )
    ? "final"
    : "transient";
}

const PULL_WAITS_MS = [5_000, 20_000];

/** Pulls an image that is not there yet, up to three times: a first install pulls a dozen, and a registry has hiccups. */
export async function ensureImage(
  docker: Docker,
  ref: string,
  log?: (m: string) => void,
  waits = PULL_WAITS_MS,
  progress?: PullProgress,
): Promise<void> {
  if (await docker.hasImage(ref)) return;
  log?.(`pull ${ref}`);
  progress?.start(ref);
  for (let i = 0; ; i++) {
    try {
      await docker.pull(ref, progress && ((id, bytes, whole) => progress.layer(id, bytes, whole)));
      progress?.ready(ref);
      return;
    } catch (e) {
      // anything else did not come from the registry: Docker itself cannot be reached
      if (!(e instanceof DockerError)) throw e;
      const kind = pullErrorKind(e.message);
      if (kind === "rate-limit")
        throw new DockerError(
          e.status,
          `Docker Hub allows only so many downloads without a login per internet address, and this one has used them up. Wait a few hours and run Apply again, or run "docker login" and "docker pull ${ref}" on the host: Loge then uses that image (the login alone does not help, Loge cannot use it). Docker Hub said: ${e.message}`,
        );
      const wait = waits[i];
      if (kind === "final" || wait === undefined) {
        const why = pullProblem(ref, e.message);
        throw why ? new DockerError(e.status, `${why} Docker said: ${e.message}`) : e;
      }
      log?.(`${e.message.trim()}; trying again in ${wait / 1000} s`);
      await sleep(wait);
    }
  }
}

/** The Docker volumes a NAS storage needs: the media folder, and downloads when they are not inside it. */
export function nasVolumesFor(c: Config): ReturnType<typeof nasVolume>[] {
  if (!c.storage.nas) return [];
  const media = c.storage.media.replace(/\/+$/, "") || "/";
  const dl = c.storage.downloads.replace(/\/+$/, "") || "/";
  const wanted = [nasVolume(c, media, "media")];
  if (!(dl === media || dl.startsWith(media === "/" ? "/" : `${media}/`))) wanted.push(nasVolume(c, dl, "downloads"));
  return wanted;
}

/** Create the Docker volumes for the NAS paths (if any) and drop stale ones that nothing uses any more. */
export async function ensureNasVolumes(docker: Docker, c: Config): Promise<string[]> {
  const wanted = nasVolumesFor(c);
  for (const v of wanted)
    await docker.ensureVolume(v.name, { "loge.managed": "true", "loge.nas": "true" }, v.driverOpts);
  return wanted.map((v) => v.name);
}

export async function dropStaleNasVolumes(docker: Docker, keep: string[]): Promise<void> {
  for (const v of await docker.listVolumes("loge.nas=true")) {
    if (!keep.includes(v.Name)) await docker.removeVolume(v.Name); // in use → stays, removed on a later run
  }
}

export interface StorageOpts {
  /** FOLDERS_KEY of state.json: with it the check stops when those folders are gone */
  known?: unknown;
  /**
   * For a test: afterwards the folders it made are removed again, those that are still empty. Only with the run lock
   * held all the while, or an Apply could have found them and count on them.
   */
  tidy?: boolean;
  /** look for videos outside Loge's folders, too (`loose`) */
  loose?: boolean;
}

/**
 * Create Movies/, TV/ and the downloads folder and prove that uid:gid can write, read and delete there. Local folders are
 * created as root and handed to uid:gid; on a NAS root has no special rights (root squash, cifs uid=), so they are created
 * as uid:gid directly.
 */
export async function checkStorage(
  docker: Docker,
  c: Config,
  log?: (m: string) => void,
  opts: StorageOpts = {},
): Promise<StorageCheck> {
  const undo: (() => Promise<unknown>)[] = [];
  const r = await check(docker, c, log, opts, opts.tidy ? undo : undefined);
  for (const f of undo.reverse()) await f().catch(() => {}); // an empty folder that stays is no reason to fail
  return r;
}

async function check(
  docker: Docker,
  c: Config,
  log: ((m: string) => void) | undefined,
  { known, loose }: StorageOpts,
  /** filled with how to remove what the check makes */
  undo: (() => Promise<unknown>)[] | undefined,
): Promise<StorageCheck> {
  const lines: StorageCheck["lines"] = [];
  const own = `${c.storage.uid}:${c.storage.gid}`;
  try {
    await ensureImage(docker, helper(), log);
    const vols = await ensureNasVolumes(docker, c);
    if (vols.length) lines.push({ ok: true, text: `Docker volume ${vols.join(", ")} (${c.storage.nas?.type})` });
    const st = storageLayout(c);
    const extra = c.plugins.flatMap((p) => META[p].folders ?? []).map((f) => `/media/${f}`);
    const apps = arrApps(c.content);
    const dirs = [
      ...(apps.includes("radarr") ? [st.movies] : []),
      ...(apps.includes("sonarr") ? [st.tv] : []),
      ...(c.plugins.includes("downloads") || !extra.length ? [st.downloads] : []),
      // the download client's category folders: it makes them at the first download only, and until then Radarr and
      // Sonarr report a missing folder on their health page
      ...(c.plugins.includes("downloads") && !downloadsAdopted(c)
        ? apps.map((a) => `${st.downloads}/${DOWNLOAD_CATEGORY[a]}`)
        : []),
      ...extra,
    ];
    const run = (script: string, user?: string) =>
      docker.runOnce(helper(), ["sh", "-c", script], st.mounts, "none", user, 60_000);

    const shown = shownPath(c, st.mounts);
    const library = [
      ...(apps.includes("radarr") ? [st.movies] : []),
      ...(apps.includes("sonarr") ? [st.tv] : []),
      ...extra,
    ];
    const folders: Folders = {
      media: shown("/media"),
      ...(st.mounts.length > 1 ? { downloads: shown("/downloads") } : {}),
      own: library.length ? library : [st.downloads],
      files: false,
    };
    const last = isFolders(known) ? known : undefined;
    const before = await lookAt(docker, c, [...new Set([...folders.own, ...(last?.own ?? [])])]);
    const why = gone(last, folders, before);
    if (why) return { ...fail(lines, why), gone: true };
    // not known is not "none": then it stays as it was
    folders.files = before.closed.length ? !!last?.files : before.files;
    const absent = before.absent.map(shown);
    if (undo && !c.storage.nas)
      for (const path of absent) {
        const above = await existingAbove(docker, path);
        const rel = posix.relative(above, path).split("/");
        const parts = deepestFirst(rel.map((_, i) => `/at/${rel.slice(0, i + 1).join("/")}`));
        undo.push(() =>
          docker.runOnce(
            helper(),
            ["sh", "-c", `rmdir ${parts.map(q).join(" ")}`],
            [`${above}:/at`],
            "none",
            undefined,
            60_000,
            { mustExist: true },
          ),
        );
      }

    // The top of a share as media folder: are there library folders with files already, before Loge makes its own?
    let existing: string[] | undefined;
    if (c.storage.nas && (c.storage.media.replace(/\/+$/, "") || "/") === "/") {
      const lib = [...(apps.includes("radarr") ? [st.movies] : []), ...(apps.includes("sonarr") ? [st.tv] : [])];
      const look = await run(
        `for d in ${lib.map(q).join(" ")}; do [ -d "$d" ] && [ -n "$(ls -A "$d" 2>/dev/null | grep -v '^\\.loge-' | head -n 1)" ] && echo "$d"; done; exit 0`,
        own,
      ).catch(() => undefined);
      existing = (look?.output ?? "")
        .split("\n")
        .filter((l) => lib.includes(l))
        .map((l) => posix.basename(l));
    }

    const foreign: NonNullable<StorageCheck["foreign"]> = [];
    // write, read back, delete: as the user the services run as. The shell's own complaint names the path inside the
    // helper, so it is dropped: the line below names the folder as it is on the host.
    const writeTest = (ds: string[]) =>
      run(
        ds
          .map(
            (d) =>
              `f=${q(`${d}/.loge-write-test`)}; { echo loge > "$f" && [ "$(cat "$f")" = loge ] && rm "$f"; } 2>/dev/null || { o=$(stat -c 'owner %u:%g, mode %a' ${q(d)} 2>/dev/null) || { o='?'; echo ${q(`${UNREAD} ${d}`)}; }; echo "uid ${own} cannot write in "${q(shown(d))}" ($o)"; exit 3; }`,
          )
          .join("; "),
        own,
      );
    const cannotWrite = async (output: string, kept: typeof foreign) => {
      // uid:gid could not even look at the folder (no right to pass a folder above it): its owner as root sees it
      const unread = output.split("\n").find((l) => l.startsWith(`${UNREAD} `));
      let out = output
        .split("\n")
        .filter((l) => !l.startsWith(`${UNREAD} `))
        .join("\n")
        .trim();
      if (unread) {
        const d = unread.slice(UNREAD.length + 1);
        const r = await run(`stat -c 'owner %u:%g, mode %a' ${q(d)} 2>/dev/null`).catch(() => undefined);
        const seen = r?.code === 0 ? r.output.trim() : "";
        out = out.replace(" (?)", ` (${seen ? `${seen}; ` : ""}uid ${own} may not even open it)`);
      }
      const synology = !c.storage.nas && (await onSynology(docker));
      const theirs = kept.find((f) => out.includes(`cannot write in ${f.path} `));
      const hint = c.storage.nas
        ? "Check the share's permissions for this login (or the NFS export's uid mapping)."
        : theirs
          ? `${theirs.path} already has files and belongs to ${ownerText([theirs.owner])}; Loge does not change the owner of a folder with files in it. ${ownerAdvice(c, { foreign: [theirs] }, synology)} Or give Loge an empty folder of its own, for example ${ownFolder(c)}.`
          : synology
            ? SYNOLOGY_ADVICE
            : `Fix on the host: sudo chown -R ${own} <folder>, or pick the uid:gid that owns the folder.`;
      const failed = fail(lines, `${out} ${hint}`);
      return theirs ? { ...failed, foreign: [theirs] } : failed;
    };

    /** what a script with SAY_NEW said besides that; the folders it made go again after a test */
    const noted = (output: string) => {
      const { made, rest } = splitNew(output);
      if (made.length) undo?.push(() => run(`rmdir ${made.map(q).join(" ")}`, c.storage.nas ? own : undefined));
      return rest;
    };
    if (!c.storage.nas) {
      // A folder that already has files keeps its owner: it may be somebody's library, which other programs and the
      // NAS's own users work with. Only what Loge makes here, or finds without files, is handed to the services' user.
      // First look, changing nothing: KEEP for a folder with files and another owner (or one that cannot be read),
      // MINE for one with files that is the services' already.
      const look = await run(
        `for d in ${dirs.map(q).join(" ")}; do [ -d "$d" ] || continue; ls -A "$d" >/dev/null 2>&1 || { echo "KEEP ?:? $d"; continue; }; [ -n "$(find "$d" -mindepth 1 ! -type d ! -name .loge-write-test ! -name .loge-hl 2>/dev/null | head -n 1)" ] || continue; o=$(stat -c '%u:%g' "$d" 2>/dev/null) || o='?:?'; if [ "$o" = ${q(own)} ]; then echo "MINE $d"; else echo "KEEP $o $d"; fi; done; exit 0`,
      );
      const settled = new Set<string>();
      for (const l of look.output.split("\n")) {
        const m = /^(?:MINE|KEEP (\d+:\d+|\?:\?)) (.+)$/.exec(l);
        if (!m?.[2] || !dirs.includes(m[2]) || settled.has(m[2])) continue;
        settled.add(m[2]);
        if (m[1]) foreign.push({ path: shown(m[2]), owner: m[1] });
      }
      // Can the services write where the owner stays? Asked before anything is made, so that a "no" leaves the host
      // as it was and the same test passes once the owner or the folder is changed.
      const keptDirs = dirs.filter((d) => foreign.some((f) => f.path === shown(d)));
      if (keptDirs.length) {
        const wr = await writeTest([...new Set(keptDirs)]);
        if (wr.code !== 0) return await cannotWrite(wr.output, foreign);
      }
      const make = [...new Set(dirs.filter((d) => !settled.has(d)))];
      if (make.length) {
        const mk = await run(
          `${SAY_NEW}for d in ${make.map(q).join(" ")}; do new "$d"; e=$(mkdir -p "$d" 2>&1 && chown ${own} "$d" 2>&1) || { echo "FAIL $d"; echo "$e"; exit 3; }; done`,
        );
        const said = noted(mk.output);
        if (mk.code !== 0) {
          const out = said.split("\n");
          const at = out.findIndex((l) => l.startsWith("FAIL "));
          const d = at < 0 ? undefined : out[at]?.slice(5);
          const why = (at < 0 ? out : out.slice(at + 1)).join("\n").trim();
          return fail(
            lines,
            d ? `cannot create ${shown(d)}: ${why.replaceAll(d, shown(d))}` : `cannot create the folders: ${why}`,
          );
        }
      }
    } else {
      const mkdirs = () =>
        run(`${SAY_NEW}for d in ${dirs.map(q).join(" ")}; do new "$d"; done; mkdir -p ${dirs.map(q).join(" ")}`, own);
      const mk = await mkdirs().catch(async (e: Error) => {
        // a NAS volume mounts its folder on the share directly, which fails while that folder does not exist yet
        if (!isMissingMountPath(e.message)) throw e;
        const asked = await createNasFolders(docker, c, undefined, (made) => {
          if (made.length) undo?.unshift(() => onNasRoot(docker, c, 'for d; do rmdir "$d"; done', made));
        });
        if (!asked.length) throw e;
        lines.push({ ok: true, text: `created ${asked.join(", ")} on the share` });
        return mkdirs();
      });
      const said = noted(mk.output);
      if (mk.code !== 0) return fail(lines, `uid ${own} cannot create folders on the share: ${said.trim()}`);
    }
    if (absent.length && !c.storage.nas && !undo)
      lines.push({
        ok: true,
        text: `${absent.join(" and ")} ${absent.length === 1 ? "was" : "were"} not there before`,
      });
    lines.push({ ok: true, text: `folders ${dirs.map(shown).join(", ")}` });
    for (const f of foreign)
      lines.push({
        ok: true,
        text: `${f.path} has files already and keeps its owner${f.owner === "?:?" ? "" : ` ${f.owner}`}`,
      });

    const wr = await writeTest(dirs);
    if (wr.code !== 0) return await cannotWrite(wr.output, foreign);
    lines.push({ ok: true, text: `uid ${own} can write, read and delete` });

    // hardlinks from downloads into the library: instant imports without a second copy. Tried in a library folder made
    // above, and only when something is imported at all.
    const target = apps.includes("radarr") ? st.movies : apps.includes("sonarr") ? st.tv : undefined;
    let hardlinks: boolean | undefined;
    if (c.plugins.includes("downloads") && target) {
      if (st.mounts.length === 1) {
        const hl = await run(
          `a=${q(`${st.downloads}/.loge-hl`)}; b=${q(`${target}/.loge-hl`)}; echo x > "$a" && ln "$a" "$b" 2>&1; r=$?; rm -f "$a" "$b"; exit $r`,
          own,
        );
        hardlinks = hl.code === 0;
        // "ln: /media/TV/.loge-hl: Cross-device link": a share without hardlinks and another disk below are told apart
        const why = /^ln: .*: ([^:\n]{1,80})$/m.exec(hl.output.trim())?.[1];
        lines.push({
          ok: hardlinks,
          text: hardlinks
            ? "hardlinks work (imports are instant)"
            : `no hardlinks here${why ? ` (${why})` : ""}: imports will copy files`,
        });
      } else {
        hardlinks = false;
        lines.push({ ok: false, text: "downloads and media are separate mounts: imports will copy files" });
      }
    }
    const aside =
      loose && apps.length ? await looseVideo(run, [...dirs, st.movies, st.tv], own, !!c.storage.nas) : undefined;
    return {
      ok: true,
      lines,
      folders,
      ...(aside ? { loose: shown(aside) } : {}),
      ...(absent.length ? { absent } : {}),
      ...(hardlinks === undefined ? {} : { hardlinks }),
      ...(existing?.length ? { existing } : {}),
      ...(foreign.length ? { foreign } : {}),
    };
  } catch (e) {
    const msg = (e as Error).message;
    return fail(lines, msg, !!missingFolder(msg) && (await onSynology(docker)));
  }
}

/**
 * A video outside `own` in the media folder, at most as deep as `Films/A Film (2020)/film.mkv`. Only a hint hangs on it: a
 * large or slow disk gets ten seconds, and folders with a dot, @ or # in front (recycle bins, a NAS's own) are left out.
 */
async function looseVideo(
  run: (script: string, user?: string) => Promise<{ code: number; output: string }>,
  own: string[],
  user: string,
  nas: boolean,
): Promise<string | undefined> {
  const skip = own.filter((d) => d.startsWith("/media/")).map((d) => `-path ${q(d)}`);
  const script = `timeout 10 find /media -mindepth 1 -maxdepth 3 \\( ${[...skip, "-name '.*'", "-name '@*'", "-name '#*'"].join(" -o ")} \\) -prune -o -type f -print 2>/dev/null | grep -iEm1 ${q(VIDEO.source)}; exit 0`;
  const r = await run(script, nas ? user : undefined).catch(() => undefined);
  const found = r?.output.split("\n")[0]?.trim();
  return found?.startsWith("/media/") ? found : undefined;
}

/** The write test's line for a folder whose owner the services' user cannot read. */
const UNREAD = "LOGE-UNREADABLE";

const isMissingMountPath = (error: string) =>
  /failed to mount|error while mounting/i.test(error) && /no such file|ENOENT/i.test(error);

/**
 * Create the media and downloads folders on the NAS itself, as uid:gid, through a throwaway volume on the share's (or
 * export's) root. Returns the folders it was asked to create (none when both are the root). `onMade` gets those that
 * were not there (paths in the helper), also when it fails half way. Not in the folder picker's queue
 * (`oneProbeAtATime`): an Apply does not wait for somebody's listing.
 */
export async function createNasFolders(
  docker: Docker,
  c: Config,
  timeoutMs = 60_000,
  onMade?: (made: string[]) => void,
): Promise<string[]> {
  if (!c.storage.nas) return [];
  const subs = [
    ...new Set(
      [c.storage.media, c.storage.downloads]
        .map((p) => posix.normalize(`/${p}`).replace(/\/+$/, ""))
        .filter((p) => p !== "" && p !== "/"),
    ),
  ];
  if (!subs.length) return [];
  const script = `${SAY_NEW}for d; do new "/nas$d"; mkdir -p "/nas$d" || exit 3; done`;
  const r = await onNasRoot(docker, c, script, subs, timeoutMs);
  const { made, rest } = splitNew(r.output);
  onMade?.(made);
  if (r.code !== 0)
    throw new Error(
      `uid ${c.storage.uid}:${c.storage.gid} cannot create ${subs.join(", ")} on the share: ${rest.trim()}`,
    );
  return subs;
}

/** A script with the top of the share (or export) at /nas, as uid:gid, through a throwaway volume. */
function onNasRoot(docker: Docker, c: Config, script: string, args: string[], timeoutMs = 60_000) {
  const root = nasVolume(c, "/", "media");
  const name = probeVolumeName(root.name);
  return inProbeVolume(
    docker,
    name,
    root.driverOpts,
    () =>
      docker.runOnce(
        helper(),
        ["sh", "-c", script, "sh", ...args],
        [`${name}:/nas`],
        "none",
        `${c.storage.uid}:${c.storage.gid}`,
        timeoutMs,
      ),
    timeoutMs,
  );
}

// ------------------------------------------------------------------ throwaway volumes that mount the NAS

export const PROBE_LABELS = { "loge.managed": "true", "loge.probe": "true" };
/** Longer than any probe volume is in use, also one whose mount hangs until Docker's own limits, with a margin. */
export const PROBE_MAX_MS = 5 * 60_000;

/**
 * A probe volume of its own for each use. Two probes that shared a name could remove each other's volume, and Docker
 * then gives the second one's container a new, empty local volume of that name: an empty share that "mounted".
 */
export const probeVolumeName = (nasVolumeName: string): string =>
  `${nasVolumeName.replace(/^loge-nas-media-/, "loge-probe-")}-${randomBytes(3).toString("hex")}`;

/** `work`, or an error with `why` after `ms`; `work` then goes on unobserved. */
export async function within<T>(work: Promise<T>, ms: number, why: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(why)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * Do `work` with a probe volume, which is removed afterwards. All of it gets `ms`: Docker mounts a share when it starts
 * the container, and with a NAS that does not answer, that start, the container's removal and the volume's each wait for
 * Docker's own limit. They then end in the background; what they leave goes with `dropLeftoverProbes`.
 */
export function inProbeVolume<T>(
  docker: Docker,
  name: string,
  driverOpts: Record<string, string> | undefined,
  work: () => Promise<T>,
  ms: number,
): Promise<T> {
  const all = async () => {
    await docker.ensureVolume(name, PROBE_LABELS, driverOpts);
    try {
      return await work();
    } finally {
      await docker.removeVolume(name);
    }
  };
  return within(all(), ms, `The NAS did not answer within ${ms / 1000} s.`);
}

let probes: Promise<unknown> = Promise.resolve();
/** The folder picker's NAS listings one after the other, so that a few quick clicks do not mount the share all at once. */
export function oneProbeAtATime<T>(f: () => Promise<T>): Promise<T> {
  const r = probes.then(f);
  probes = r.catch(() => {});
  return r;
}

/**
 * Remove the probe volumes an interrupted probe left behind (they hold the NAS password in their options). Only those
 * older than PROBE_MAX_MS: a younger one may belong to a run in another process (`loge apply` creates folders on the
 * share too). One still in use stays (Docker answers 409) and goes next time.
 */
export async function dropLeftoverProbes(
  docker: Pick<Docker, "listVolumes" | "removeVolume">,
  now = Date.now(),
): Promise<number> {
  let removed = 0;
  for (const v of await docker.listVolumes("loge.probe=true")) {
    const made = v.CreatedAt ? Date.parse(v.CreatedAt) : Number.NaN;
    if (now - made < PROBE_MAX_MS) continue;
    if (await docker.removeVolume(v.Name)) removed++;
  }
  return removed;
}

/**
 * dropLeftoverProbes at the start of a run and of the panel, next to the helper cleanup: an install whose storage
 * dialog is never opened again must not keep a NAS password in a volume. Errors are logged, never thrown.
 */
export async function cleanupProbes(
  docker: Pick<Docker, "listVolumes" | "removeVolume">,
  log: (m: string) => void,
  now = Date.now(),
): Promise<number> {
  try {
    const removed = await dropLeftoverProbes(docker, now);
    if (removed) log(`removed ${removed} leftover NAS probe volume${removed === 1 ? "" : "s"}`);
    return removed;
  } catch (e) {
    log(`probe cleanup: ${(e as Error).message}`);
    return 0;
  }
}

/** What a failed NAS mount usually means, in words. */
export function mountHint(error: string): string {
  if (!/failed to mount|mount\.(cifs|nfs)|error while mounting/i.test(error)) return "";
  if (/permission denied|EACCES|access denied/i.test(error)) return "The NAS refused the login or the share. ";
  if (/no such file|not found|ENOENT|bad export/i.test(error)) return "The share or export does not exist. ";
  if (/timed out|unreachable|host is down|no route|connection refused/i.test(error))
    return "The NAS is not reachable from this host. ";
  if (/invalid argument|EINVAL|protocol not supported/i.test(error))
    return "The NAS refused the protocol version; try another one. ";
  return "";
}

/**
 * Docker's error for a folder on this host that does not exist and that this Docker does not create (Synology's does
 * not), in words: what is missing and what to do. Undefined for any other error. `synology`: Loge runs on one.
 */
export function missingFolder(error: string, synology = false): string | undefined {
  const m =
    /Bind mount failed: '([^']+)' does not exists?/i.exec(error) ??
    /bind source path does not exist: (\S+)/i.exec(error);
  if (!m) return undefined;
  const docker = (error.match(/(?:Bind mount failed|invalid mount config|bind source path)[^\n]*/i)?.[0] ?? "").trim();
  return `The folder ${m[1]} does not exist on this host. Create it first${synology ? " in File Station, inside a shared folder such as /volume1/Media" : ""}, or choose a folder that exists, then try again. (Docker: ${docker})`;
}

function fail(lines: StorageCheck["lines"], error: string, synology = false): StorageCheck {
  const msg = missingFolder(error, synology) ?? mountHint(error) + redactMountError(error);
  lines.push({ ok: false, text: msg });
  return { ok: false, lines, error: msg };
}

export interface DirListing {
  path: string;
  exists: boolean;
  dirs: string[];
  owner?: { uid: number; gid: number; mode: string };
  free?: string;
}

/** Lists the sub-directories of "$1": NOPE if it is not there, else owner, free space, then one folder per line. */
export const LIST_SCRIPT = `cd "$1" 2>/dev/null || { echo NOPE; exit 0; }; stat -c '%u %g %a' .; df -h . | tail -1 | awk '{print $4}'; for d in * .[!.]*; do [ -d "$d" ] && [ ! -L "$d" ] && echo "$d"; done; exit 0`;

export function parseListing(path: string, output: string): DirListing {
  const out = output.split("\n").filter((l) => l !== "");
  if (out[0] === "NOPE") return { path, exists: false, dirs: [] };
  const [uid, gid, mode] = (out[0] ?? "").split(" ");
  return {
    path,
    exists: true,
    owner: { uid: Number(uid), gid: Number(gid), mode: mode ?? "" },
    free: out[1],
    dirs: out.slice(2).sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * The host's / in the folder picker's helper, read-only. No propagation mode: Docker then takes rslave where / is a
 * shared mount (most Linux hosts), and a private copy where it is not (Synology DSM). Asking for rslave fails on a
 * private / ("is not a shared or slave mount"), and rprivate is refused because / holds Docker's own data folder.
 */
export const HOST_ROOT_MOUNT = "/:/host:ro";

/** List sub-directories of a host path (helper with / mounted read-only at /host). */
export async function browse(docker: Docker, path: string): Promise<DirListing> {
  const p = posix.normalize(`/${path}`).replace(/\/+$/, "") || "/";
  await ensureImage(docker, helper());
  const host = `/host${p === "/" ? "" : p}`;
  const r = await docker.runOnce(
    helper(),
    ["sh", "-c", LIST_SCRIPT, "sh", host],
    [HOST_ROOT_MOUNT],
    "none",
    undefined,
    20_000,
  );
  return parseListing(p, r.output);
}

export interface FolderSuggestion {
  /** a folder for films and series that fits this host; null when there is none to name */
  media: string | null;
  owner?: { uid: number; gid: number };
  /** where a NAS keeps its shared folders: the folder picker starts there */
  root: string | null;
}

/** Shared folders that are for films by their name, best first. The case differs between NAS makers and people. */
const MEDIA_NAMES = ["media", "multimedia", "video", "videos"];

/**
 * The places where a NAS keeps its shared folders (Synology /volume1, QNAP /share, Unraid /mnt/user) with what is in
 * them, and /srv. -d and stat -L follow links: on a QNAP the shared folders below /share are links to the volume.
 */
export const SUGGEST_SCRIPT = `cd "$1" || exit 1; for d in volume[0-9]* share mnt/user srv volume[0-9]*/* share/* mnt/user/*; do [ -d "$d" ] && echo "$(stat -L -c '%u %g' "$d") /$d"; done; exit 0`;

/**
 * The media folder to suggest. On a NAS only a shared folder that exists: anything else would be on its small system
 * partition or no shared folder at all, and a Synology's Docker does not create a missing folder. Elsewhere
 * /srv/media, which Docker creates.
 */
export function suggestFolder(output: string): FolderSuggestion {
  const found = output.split("\n").flatMap((l) => {
    const m = /^(\d+) (\d+) (\/.+)$/.exec(l);
    return m ? [{ path: m[3] as string, owner: { uid: Number(m[1]), gid: Number(m[2]) } }] : [];
  });
  const has = (p: string) => found.some((f) => f.path === p);
  const number = (p: string) => Number(/\d+/.exec(p)?.[0]);
  const volumes = found
    .map((f) => f.path)
    .filter((p) => /^\/volume\d+$/.test(p))
    .sort((a, b) => number(a) - number(b));
  // a /share can be anybody's; a QNAP's has its volumes in it (CACHEDEV1_DATA, ZFS1_DATA)
  const qnap = found.some((f) => /^\/share\/[^/]+_DATA$/.test(f.path));
  const roots = volumes.length ? volumes : qnap ? ["/share"] : has("/mnt/user") ? ["/mnt/user"] : [];
  for (const name of MEDIA_NAMES)
    for (const root of roots) {
      const f = found.find((x) => posix.dirname(x.path) === root && posix.basename(x.path).toLowerCase() === name);
      if (f) return { media: f.path, owner: f.owner, root };
    }
  if (roots[0]) return { media: null, root: roots[0] };
  return { media: has("/srv") ? "/srv/media" : null, root: null };
}

/** Look at this host (read-only, like the folder picker) for the media folder to suggest. */
export async function suggestMedia(docker: Docker): Promise<FolderSuggestion> {
  await ensureImage(docker, helper());
  const cmd = ["sh", "-c", SUGGEST_SCRIPT, "sh", "/host"];
  const r = await docker.runOnce(helper(), cmd, [HOST_ROOT_MOUNT], "none", undefined, 20_000);
  return suggestFolder(r.output);
}
