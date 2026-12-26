// Desired state: loge.yaml. Hand-written in B0; written by the setup panel from B1 on.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { posix } from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { writeDurable } from "./fsutil.ts";
import { OpenProfilesSchema } from "./player/contracts.ts";
import { type Cidr, normalizeIp, parseCidr } from "./player/net.ts";
import { arrApps, CONTENT_IDS, PLUGIN_IDS, pluginProblems } from "./plugins/meta.ts";

/**
 * A path on the host. Windows paths only where Loge runs on Windows, which is Loge Desktop: its folders are in the user's
 * profile there.
 */
const isHostPath = (p: string) => p.startsWith("/") || (process.platform === "win32" && /^[A-Za-z]:[\\/]/.test(p));
const hostPath = () => z.string().refine(isHostPath, { message: "must be an absolute path" });

const lang = z.enum(["en", "de", "fr", "it", "es", "nl", "pl", "pt", "ja", "ko", "zh", "unknown", "original"]);

const indexer = z.union([
  z.string().min(1),
  z.object({ name: z.string().min(1), fields: z.record(z.string(), z.unknown()).default({}) }),
]);

/** NAS share mounted by Docker itself (local volume driver, driver_opts); no fstab, no root on the host. */
export const nasSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("smb"),
    server: z.string().min(1),
    share: z.string().min(1),
    user: z.string().default(""),
    passwordFile: z.string().startsWith("/").optional(),
    domain: z.string().optional(),
    version: z.string().default("3.0"),
  }),
  z.object({
    type: z.literal("nfs"),
    server: z.string().min(1),
    export: z.string().startsWith("/"),
    version: z.string().default("4.1"),
  }),
]);
export type Nas = z.infer<typeof nasSchema>;

/** The names Loge publishes its sites under, below the user's domain, unless they pick others. */
export const DEFAULT_HOSTS = {
  jellyfin: "watch",
  seerr: "requests",
  panel: "loge",
  audiobooks: "books",
  player: "play",
};

const hostName = () => z.string().trim().toLowerCase();
/** Any text loads: older releases took it, and such an install must keep running after an update (hostProblems). */
const hostsSchema = z
  .object({
    jellyfin: hostName().default(DEFAULT_HOSTS.jellyfin),
    seerr: hostName().default(DEFAULT_HOSTS.seerr),
    panel: hostName().default(DEFAULT_HOSTS.panel),
    audiobooks: hostName().default(DEFAULT_HOSTS.audiobooks),
    player: hostName().default(DEFAULT_HOSTS.player),
  })
  .default(DEFAULT_HOSTS);

/**
 * The player's port on the tailnet name when loge.yaml names none (docs/player.md §0.3 D5): Jellyfin keeps 443, where TV
 * apps have it typed in, and every file written before the player keeps its ports.
 */
export const PLAYER_TAILNET_PORT = 7443;

export const tailscaleSchema = z.object({
  /** host path of tailscaled's LocalAPI socket; its folder is mounted read-only into a short-lived helper */
  socket: z.string().startsWith("/").endsWith(".sock").default("/run/tailscale/tailscaled.sock"),
  /** HTTPS port on the tailnet name per service */
  ports: z
    .object({
      jellyfin: z.number().int().min(1).max(65535).default(443),
      seerr: z.number().int().min(1).max(65535).default(8443),
      panel: z.number().int().min(1).max(65535).default(9443),
      audiobooks: z.number().int().min(1).max(65535).default(10443),
      /** optional, so files from before the player keep parsing as they were; PLAYER_TAILNET_PORT when unset */
      player: z.number().int().min(1).max(65535).optional(),
    })
    .default({ jellyfin: 443, seerr: 8443, panel: 9443, audiobooks: 10443 }),
});

/** One address or a network in CIDR form ("192.168.20.10", "192.168.7.0/24", "fd00::1"). */
export function isAddress(v: string): boolean {
  const [ip = "", bits, more] = v.split("/");
  const kind = isIP(ip);
  if (!kind || more !== undefined) return false;
  return bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= (kind === 4 ? 32 : 128));
}

export const accessSchema = z
  .object({
    mode: z.enum(["lan", "domain", "proxy", "tailscale"]).default("lan"),
    /**
     * Source addresses on the LAN that count as "away from home" for Jellyfin (it then measures the line and applies
     * its remote bitrate limit): a tailnet subnet router or a VPN gateway, which hands remote devices on to the LAN
     * under its own LAN address. Empty by default. Visitors through Tailscale Serve count as remote without it.
     */
    remote: z
      .array(z.string().trim().refine(isAddress, "an IP address or a network like 192.168.7.0/24"))
      .max(32)
      .default([]),
    /** Loge's apps find this server by themselves in the home network (docs/player.md §2.4.2); only with the player */
    discovery: z.boolean().default(true),
    /** Caddy serves <hosts.x>.<domain> */
    domain: z
      .string()
      .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i)
      .optional(),
    email: z.email().optional(),
    hosts: hostsSchema,
    /** ACME directory and its root certificate (staging, Pebble, a private CA); Let's Encrypt when unset. */
    acme: z.object({ ca: z.url().optional(), caRoot: z.string().startsWith("/").optional() }).optional(),
    /**
     * Tailscale on the host publishes the services on its MagicDNS name (src/tailscale.ts). Kept after switching to
     * another mode, so the next run takes Loge's entries out of Tailscale Serve again.
     */
    tailscale: tailscaleSchema.optional(),
  })
  .default({
    mode: "lan",
    remote: [],
    discovery: true,
    hosts: DEFAULT_HOSTS,
  });

/** Services Loge can take over from an existing stack instead of creating its own (UX5 and UX5.1, src/adopt.ts). */
export const ADOPTABLE = ["jellyfin", "sonarr", "radarr", "prowlarr", "bazarr", "seerr"] as const;
export type Adoptable = (typeof ADOPTABLE)[number];

/**
 * A container of the user's own that Loge uses instead of creating one: found by name, never pulled, recreated, stopped
 * or removed. `connect`: Loge may attach it to the loge network (no restart); without it Loge uses its published port.
 */
export const adoptSchema = z
  .partialRecord(
    z.enum(ADOPTABLE),
    z.object({
      container: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
      connect: z.boolean().default(true),
      /**
       * Bazarr only, opt-in: when it has no language profile at all, Loge adds its own (the language preset's languages)
       * as the default for new series and films. A Bazarr that has a profile is never touched.
       */
      languageProfile: z.boolean().optional(),
    }),
  )
  .default({});

const HOST_NAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/** A proxy the player may trust: an IP address, a CIDR range or a host name. */
const proxyEntry = z.string().refine((v) => isIP(v) !== 0 || parseCidr(v) !== null || HOST_NAME.test(v), {
  message: "an IP address, a CIDR range (10.0.0.0/8) or a host name",
});

export const configSchema = z.object({
  version: z.literal(1),
  storage: z.object({
    nas: nasSchema.optional(),
    /** host path, or with `nas` a path inside the share ("/" = its root) */
    media: hostPath(),
    downloads: hostPath(),
    uid: z.number().int().nonnegative().default(1000),
    gid: z.number().int().nonnegative().default(1000),
  }),
  access: accessSchema,
  hardware: z
    .object({ transcode: z.enum(["none", "vaapi", "qsv", "nvenc"]).default("none") })
    .default({ transcode: "none" }),
  mode: z.enum(["download", "streaming", "hybrid"]).default("hybrid"),
  /** films, series, anime: which *arr apps, libraries and folders exist (empty = no video, e.g. audiobooks only) */
  content: z.array(z.enum(CONTENT_IDS)).default(["movies", "series"]),
  plugins: z.array(z.enum(PLUGIN_IDS)).default(["core"]),
  presets: z
    .object({
      language: z
        .object({ require: z.array(lang).default([]), prefer: z.array(lang).default(["original", "en"]) })
        .default({ require: [], prefer: ["original", "en"] }),
      quality: z.enum(["4k", "balanced-1080p", "compatible"]).default("balanced-1080p"),
    })
    .default({ language: { require: [], prefer: ["original", "en"] }, quality: "balanced-1080p" }),
  sources: z
    .object({
      debrid: z
        .object({
          provider: z.string().min(1),
          keyFile: hostPath().default("/data/secrets/debrid.key"),
        })
        .optional(),
      indexers: z.array(indexer).default([]),
      streamAddons: z
        .array(
          z.union([
            z.string().min(1),
            z.object({ type: z.string().min(1), options: z.record(z.string(), z.unknown()).default({}) }),
          ]),
        )
        .default([]),
    })
    .default({ indexers: [], streamAddons: [] }),
  /**
   * `user`: the name of the panel's admin and of the login Loge gives the services. `passwordFile` is from installs up to
   * 0.2.1, where one password was both: the next Apply moves the services to their own generated password
   * (secrets/services.pass) and drops the entry (src/ctx.ts).
   */
  admin: z
    .object({ user: z.string().min(1).default("admin"), passwordFile: z.string().startsWith("/").optional() })
    .default({ user: "admin" }),
  timezone: z.string().default("Etc/UTC"),
  /** Metadata language/country for Jellyfin and Seerr, e.g. "de" / "CH". */
  locale: z
    .object({ language: z.string().default("en"), country: z.string().default("US") })
    .default({ language: "en", country: "US" }),
  adopt: adoptSchema,
  /**
   * The people of the household; each gets a Jellyfin account (src/wire/household.ts). `id` stays when the name changes.
   * `newTitles`: what they may add to the library: nothing, requests that wait for the admin's OK, or at once.
   */
  profiles: z
    .array(
      z.object({
        id: z.string().regex(/^[a-z0-9]{8,32}$/),
        // the signs Jellyfin takes for a user name
        name: z
          .string()
          .trim()
          .min(1)
          .max(40)
          .regex(/^[\p{L}\p{Mn}\p{Nd}\p{Pc} '.@+-]+$/u, "letters, digits, spaces and - _ ' . @ + only"),
        newTitles: z.enum(["none", "ask", "auto"]).default("ask"),
      }),
    )
    .max(20)
    .optional(),
  /**
   * Where a message goes when a job stays red or works again (src/notify.ts); none without it. The address often holds a
   * topic or a token, so nothing prints it.
   */
  notify: z
    .object({
      url: z.string().refine((u) => /^https?:$/.test(URL.canParse(u) ? new URL(u).protocol : ""), {
        message: "must be an address that starts with http:// or https://",
      }),
    })
    .optional(),
  /** B2.3, the player */
  player: z
    .object({
      /**
       * Where the player starts with the profiles instead of a login, and opens one without a PIN: `home` (default),
       * `tailnet` (also through Loge's own Tailscale address, access mode "tailscale" only) or `never`.
       */
      openProfiles: OpenProfilesSchema.optional(),
      /** what happens when a household member without a Seerr user asks for a title (D11) */
      newRequesters: z.enum(["import", "auto", "admin"]).default("import"),
      /**
       * Access mode "proxy" only (the user's own proxy in front; otherwise Loge's Caddy is the one trusted proxy):
       * `always` makes the player's cookie Secure whatever the proxy says, for a proxy that terminates HTTPS without
       * sending `X-Forwarded-Proto`. Default `auto`: Secure when a trusted proxy says HTTPS.
       */
      cookies: z.enum(["auto", "always"]).optional(),
      /**
       * Access mode "proxy" only: the proxies whose `X-Forwarded-For`/`-Proto` the player believes, as IP addresses,
       * CIDR ranges or host names (resolved by the player). Default: nobody.
       */
      trustedProxies: z.array(proxyEntry).max(8).optional(),
      /**
       * Films to take along (docs/player.md §2.4.6): the most the converted files may take on the server's disk, in GB.
       * 20 when unset; 0 switches downloads off.
       */
      downloadsGb: z.number().int().min(0).max(10_000).optional(),
    })
    .optional(),
  /** the daily backup of the settings in /data/backup (src/backup.ts): how many stay, 7 when unset; 0 switches it off */
  backup: z.object({ keep: z.number().int().min(0).max(365).optional() }).optional(),
});

export type Config = z.infer<typeof configSchema>;

export function loadConfig(path: string, onUnknownKeys?: (keys: string[]) => void): Config {
  const raw: unknown = parse(readFileSync(path, "utf8"));
  const config = parseConfig(raw, path);
  const unknown = onUnknownKeys ? unknownKeyTexts(raw) : [];
  if (unknown.length) onUnknownKeys?.(unknown);
  return config;
}

/**
 * Keys in a loge.yaml that Loge does not know, by their path, with the known key a typo was probably meant for. They are
 * ignored (so an older Loge still reads the file of a newer one), which nobody would notice. `raw` has passed parseConfig.
 */
export function unknownKeys(raw: unknown): { path: string; meant?: string }[] {
  const out: { path: string; meant?: string }[] = [];
  // the schema leaves out what it does not know, and keeps the free fields of indexers and add-ons as they are
  const walk = (given: unknown, kept: unknown, path: (string | number)[]) => {
    if (typeof given !== "object" || !given || typeof kept !== "object" || !kept) return;
    for (const [k, v] of Object.entries(given)) {
      const at = [...path, Array.isArray(given) ? Number(k) : k];
      if (k in kept) walk(v, (kept as Record<string, unknown>)[k], at);
      else {
        const free = knownKeys(path).filter((x) => !(x in given));
        const meant = free.map((x) => ({ x, d: edits(k, x) })).sort((a, b) => a.d - b.d)[0];
        out.push({ path: at.join("."), ...(meant && meant.d <= 2 && meant.d < k.length ? { meant: meant.x } : {}) });
      }
    }
  };
  walk(raw, configSchema.safeParse(raw).data, []);
  return out;
}

/** The same as text: `acess (did you mean "access"?)`. */
export const unknownKeyTexts = (raw: unknown): string[] =>
  unknownKeys(raw).map((u) => `${u.path}${u.meant ? ` (did you mean "${u.meant}"?)` : ""}`);

/** The keys the schema has at a place in loge.yaml. */
function knownKeys(path: (string | number)[]): string[] {
  type Node = { properties?: Record<string, Node>; items?: Node; anyOf?: Node[]; oneOf?: Node[] };
  const flat = (n: Node): Node[] => [n, ...[...(n.anyOf ?? []), ...(n.oneOf ?? [])].flatMap(flat)];
  let at = flat(z.toJSONSchema(configSchema, { io: "input", unrepresentable: "any" }) as Node);
  for (const k of path)
    at = at.flatMap((n) => (typeof k === "number" ? n.items : n.properties?.[k]) ?? []).flatMap(flat);
  return at.flatMap((n) => Object.keys(n.properties ?? {}));
}

/** How many letters to add, drop or change to get from `a` to `b`. */
function edits(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next.push(
        Math.min((row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1, (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)),
      );
    row = next;
  }
  return row[b.length] ?? 0;
}

/** Validate a config object (from the panel or a file) and apply the same rules as loadConfig. */
export function parseConfig(raw: unknown, where = "config"): Config {
  const res = configSchema.safeParse(raw);
  if (!res.success) {
    const issues = res.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new Error(`${where} is invalid:\n${issues}`);
  }
  return check(res.data, where);
}

function check(c: Config, where: string): Config {
  if (!c.plugins.includes("core")) c.plugins.unshift("core");
  const bad: string[] = [];
  if (!c.storage.nas) {
    for (const k of ["media", "downloads"] as const) {
      const why = forbiddenHostPath(c.storage[k]);
      if (why) bad.push(`storage.${k}: ${why}`);
    }
  }
  // An unknown one stays as written: older releases took any text, and such an install must keep running after an update.
  // Apply and Doctor name it, and the panel saves no new one (timeZoneProblem).
  c.timezone = timeZone(c.timezone) ?? c.timezone;
  if (c.access.mode === "domain" && !c.access.domain) bad.push("access.domain: required for mode domain");
  if (c.access.mode === "tailscale" && !c.access.tailscale) c.access.tailscale = tailscaleSchema.parse({});
  const tsPorts = Object.entries(tailnetPorts(c)).map(([, p]) => p);
  if (new Set(tsPorts).size !== tsPorts.length) bad.push("access.tailscale.ports: each service needs its own port");
  for (const p of pluginProblems(c.plugins, c.mode, c.content)) bad.push(`plugins: ${p}`);
  const names = new Set([c.admin.user.toLowerCase()]);
  const ids = new Set<string>();
  for (const p of c.profiles ?? []) {
    if (names.has(p.name.toLowerCase()))
      bad.push(
        `profiles: ${p.name} is ${same(p.name, c.admin.user) ? "the admin's name" : "there twice"}; every profile needs its own name`,
      );
    if (ids.has(p.id)) bad.push(`profiles: two profiles have the id ${p.id}`);
    names.add(p.name.toLowerCase());
    ids.add(p.id);
  }
  for (const p of adoptProblems(c)) bad.push(`adopt: ${p}`);
  if (bad.length) throw new Error(`${where} is invalid:\n  ${bad.join("\n  ")}`);
  return c;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The IANA name of a time zone, or undefined for anything else. The services get it as TZ and quietly run in UTC on an
 * unknown one. A known name keeps its spelling (Etc/UTC, CET), only its case is fixed: tzdata in the images is
 * case-sensitive. Offsets like +01:00 are refused; Intl takes them, but they are not a zone the containers know.
 */
export function timeZone(name: string): string | undefined {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(name)) return undefined;
  let resolved: string;
  try {
    resolved = new Intl.DateTimeFormat("en", { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
  return same(resolved, name) ? resolved : name;
}

/** What an unknown time zone in loge.yaml means until somebody fixes it. */
export const RUNS_IN_UTC = "Until then the services run in UTC.";

/** Why a time zone cannot be used, or undefined. */
export function timeZoneProblem(name: string): string | undefined {
  if (timeZone(name)) return undefined;
  return `"${name}" is not a time zone; use a name like Europe/Zurich or Etc/UTC`;
}

const cidrs = (list: string[]) => list.map(parseCidr).filter((r): r is Cidr => r !== null);
/** Networks nobody on the internet has an address in. Not 100.64.0.0/10: some providers put their customers there. */
const PRIVATE = cidrs(["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7", "fe80::/10"]);
const LOOPBACK = cidrs(["127.0.0.0/8", "::1/128"]);

/** Whether all of `inner` is in one of `list`. */
const within = (inner: Cidr, list: Cidr[]) =>
  list.some((r) => {
    const shift = BigInt((r.family === 4 ? 32 : 128) - r.bits);
    return r.family === inner.family && inner.bits >= r.bits && inner.base >> shift === r.base >> shift;
  });

/**
 * Why the player should not trust this entry of `player.trustedProxies`, or undefined. A trusted address may name any
 * visitor it likes, so a range with strangers in it lets them guess passwords without the limits. Like an unknown time
 * zone: one that is in loge.yaml already keeps loading, Doctor names it, and the panel saves no new one.
 */
export function proxyProblem(entry: string): string | undefined {
  const plain = normalizeIp(entry);
  const range = parseCidr(plain) ?? parseCidr(`${plain}/${isIP(plain) === 6 ? 128 : 32}`);
  if (plain === "localhost" || (range && within(range, LOOPBACK)))
    return `"${entry}" is never your proxy's address: seen from the player's container that is the player itself. A proxy on this server comes from another one, which Settings → Access can fill in`;
  if (!range) return undefined;
  if (range.bits < (range.family === 4 ? 32 : 128) && !within(range, PRIVATE))
    return `"${entry}" is too wide: it has addresses of strangers on the internet in it, and whoever is trusted can guess passwords without a limit. Name only your proxy's own address`;
  if (range.base === 0n) return `"${entry}" is no address a proxy can have`;
  return undefined;
}

export type HostKey = keyof Config["access"]["hosts"];

/** The names of access.hosts that are in use: the switched-on services without an adopted Seerr, and the panel. */
export function usedHosts(c: Pick<Config, "plugins" | "adopt">): HostKey[] {
  const on = (p: Config["plugins"][number]) => c.plugins.includes(p);
  return [
    "jellyfin",
    ...(on("requests") && !isAdopted(c, "seerr") ? ["seerr" as const] : []),
    ...(on("audiobooks") ? ["audiobooks" as const] : []),
    ...(on("player") ? ["player" as const] : []),
    "panel",
  ];
}

/** What a name in access.hosts that cannot be used means until somebody fixes it. */
export const LEFT_OUT = "Until then Loge's Caddy leaves these names out; the addresses on the LAN keep working.";

/** The names in access.hosts that cannot be used, and why. One of them in the Caddyfile would keep Caddy from starting. */
function badHosts(c: Pick<Config, "access" | "plugins" | "adopt">): { keys: HostKey[]; why: string }[] {
  const { hosts, domain } = c.access;
  const out: { keys: HostKey[]; why: string }[] = [];
  const byName = new Map<string, HostKey[]>();
  for (const key of usedHosts(c)) {
    const name = hosts[key];
    // several labels ("tv.home") have always worked
    if (!HOST_NAME.test(name))
      out.push({
        keys: [key],
        why: `access.hosts.${key}: "${name}" is not a host name; use a name like "watch" (letters, digits, dashes)`,
      });
    else if (domain && `.${name}`.endsWith(`.${domain.toLowerCase()}`))
      out.push({
        keys: [key],
        why: `access.hosts.${key}: "${name}" already has the domain in it; use only the part before it, like "watch"`,
      });
    else byName.set(name, [...(byName.get(name) ?? []), key]);
  }
  for (const [name, keys] of byName)
    if (keys.length > 1)
      out.push({
        keys,
        why: `access.hosts: ${keys.slice(0, -1).join(", ")} and ${keys.at(-1)} ${keys.length > 2 ? "all" : "both"} use "${name}"; each needs its own name`,
      });
  return out;
}

/** Why names in access.hosts cannot be used; empty when all can, or when no own domain uses them. */
export const hostProblems = (c: Pick<Config, "access" | "plugins" | "adopt">): string[] =>
  c.access.mode === "domain" ? badHosts(c).map((b) => b.why) : [];

/** The problems a save would bring in: those of `now` with a service that had none `before`. */
export function newHostProblems(now: Config, before?: Config): string[] {
  if (now.access.mode !== "domain") return [];
  const had = new Set(before?.access.mode === "domain" ? badHosts(before).flatMap((b) => b.keys) : []);
  return badHosts(now).flatMap((b) => (b.keys.every((k) => had.has(k)) ? [] : [b.why]));
}

/** A service's host name below the user's domain; undefined without a domain or while the name cannot be used. */
export function publicHost(c: Pick<Config, "access" | "plugins" | "adopt">, key: HostKey): string | undefined {
  const { hosts, domain } = c.access;
  return domain && !badHosts(c).some((b) => b.keys.includes(key)) ? `${hosts[key]}.${domain}` : undefined;
}

/**
 * The tailnet port of each name Loge publishes there: the configured ones, plus the player's (its default when unset)
 * while the player is switched on.
 */
export function tailnetPorts(c: Pick<Config, "access" | "plugins">): Partial<Record<string, number>> {
  const p = c.access.tailscale?.ports;
  if (!p) return {};
  const { player, ...rest } = p;
  return c.plugins.includes("player") ? { ...rest, player: player ?? PLAYER_TAILNET_PORT } : rest;
}

/**
 * Which mixes of adopted and own services work. Loge's own Sonarr/Radarr next to an adopted one would need each other's
 * download client and folders, and Loge's own Jellyfin would not see the files of an adopted Radarr; so the download side
 * is adopted as a whole, and only together with Jellyfin. A requests app (Seerr, Jellyseerr) belongs to one Jellyfin: it
 * signs people in through it and looks there for what is available, so it is adopted only together with that Jellyfin.
 * Bazarr knows one Sonarr and one Radarr and works on their folders, so it is adopted only together with them.
 */
export function adoptProblems(c: Pick<Config, "adopt" | "content" | "plugins">): string[] {
  const a = c.adopt ?? {};
  const out: string[] = [];
  const names = new Set<string>();
  for (const [id, v] of Object.entries(a)) {
    if (v && names.has(v.container)) out.push(`container ${v.container} is named for two services`);
    if (v) names.add(v.container);
    if (id !== "jellyfin" && id !== "seerr" && id !== "bazarr" && !c.plugins.includes("downloads"))
      out.push(`${id} can only be adopted with downloads (mode Downloads only or Hybrid)`);
  }
  const arr = arrApps(c.content);
  const adoptedArr = (["sonarr", "radarr"] as const).filter((x) => a[x]);
  if ((adoptedArr.length || a.prowlarr) && !a.jellyfin)
    out.push("Sonarr, Radarr and Prowlarr can only be adopted together with your Jellyfin");
  if (adoptedArr.length || a.prowlarr) {
    const own = arr.filter((x) => !a[x]);
    if (own.length)
      out.push(
        `with your own ${[...adoptedArr, ...(a.prowlarr ? ["prowlarr"] : [])].join(" and ")}, adopt your ${own.join(" and ")} too (Loge cannot mix its own with yours yet)`,
      );
  }
  if (a.seerr) {
    if (!c.plugins.includes("requests"))
      out.push('your requests app can only be adopted with Requests switched on ("What for")');
    if (!a.jellyfin)
      out.push(
        "your requests app (Seerr) can only be adopted together with your Jellyfin: it signs people in through it and looks there for what is available. Adopt your Jellyfin too, or let Loge run its own Seerr",
      );
  }
  if (a.bazarr) {
    if (!c.plugins.includes("subtitles"))
      out.push('your Bazarr can only be adopted with Subtitles switched on ("What for")');
    else if (!adoptedArr.length)
      out.push(
        "your Bazarr can only be adopted together with your Sonarr and Radarr: it is connected to them and works on their folders. With Loge's own Sonarr and Radarr, let Loge run its own Bazarr",
      );
  }
  return out;
}

export const isAdopted = (c: Pick<Config, "adopt">, id: string) => !!c.adopt?.[id as Adoptable];
/** The download side (Sonarr, Radarr, Prowlarr) is the user's: Loge creates none of the downloads plugin's containers. */
export const downloadsAdopted = (c: Pick<Config, "adopt">) =>
  !!(c.adopt?.sonarr || c.adopt?.radarr || c.adopt?.prowlarr);

/** Host paths Loge never bind-mounts into a service (the Docker socket makes every mount root-equivalent). */
const SYSTEM = [
  "/etc",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/root",
  "/run",
  "/var/run",
  "/var/lib/docker",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/var/lib/containerd",
];

export function forbiddenHostPath(p: string): string | undefined {
  if (!isHostPath(p)) return "must be an absolute path";
  // Loge Desktop: its own folders in the profile, no Docker to hand the host's folders to
  if (!p.startsWith("/")) return p.split(/[\\/]/).includes("..") ? "must not contain .." : undefined;
  // on Windows "\\" separates, too
  if (p.split(process.platform === "win32" ? /[\\/]/ : "/").includes("..")) return "must not contain ..";
  const n = posix.normalize(p).replace(/\/+$/, "") || "/";
  if (n === "/") return "the root file system cannot be used";
  const sys = SYSTEM.find((s) => n === s || n.startsWith(`${s}/`));
  if (sys) return `${sys} is a system path`;
  // a folder above one would hand it over as well: /var holds Docker's own data and its socket
  const below = SYSTEM.find((s) => s.startsWith(`${n}/`));
  return below ? `it holds ${below}, which is a system path` : undefined;
}

/** Write loge.yaml atomically (0600: it can name secret files and indexer credentials). */
export function saveConfig(path: string, c: Config): void {
  const text = `# Loge desired state, written by the setup panel. Hand edits are fine; the panel keeps them.\n${stringify(c)}`;
  writeDurable(path, text, 0o600);
}

/** Which download client the downloads plugin uses: rdt-client needs a debrid account, qBittorrent does not. */
export function downloadClient(c: Config): "rdtclient" | "qbittorrent" {
  return c.sources.debrid ? "rdtclient" : "qbittorrent";
}

/**
 * Where downloads live inside the containers. If downloads sit below the media root, one mount covers both so the *arr
 * apps can hardlink instead of copying; otherwise downloads get a mount of their own.
 */
export function storageLayout(c: Config): { mounts: string[]; downloads: string; movies: string; tv: string } {
  const media = c.storage.media.replace(/\/+$/, "");
  const dl = c.storage.downloads.replace(/\/+$/, "");
  const src = (p: string, role: "media" | "downloads") => (c.storage.nas ? nasVolume(c, p || "/", role).name : p);
  if (dl === media || dl.startsWith(`${media}/`)) {
    return {
      mounts: [`${src(media, "media")}:/media`],
      downloads: `/media${dl.slice(media.length)}`,
      movies: "/media/Movies",
      tv: "/media/TV",
    };
  }
  return {
    mounts: [`${src(media, "media")}:/media`, `${src(dl, "downloads")}:/downloads`],
    downloads: "/downloads",
    movies: "/media/Movies",
    tv: "/media/TV",
  };
}

/**
 * The Docker volume for a path on the NAS. The name carries a hash of the mount options (password included), so a changed
 * share or login gives a new volume and the containers using it are recreated.
 */
export function nasVolume(
  c: Config,
  subpath: string,
  role: "media" | "downloads",
): { name: string; driverOpts: Record<string, string> } {
  const nas = c.storage.nas;
  if (!nas) throw new Error("no nas configured");
  const sub = subpath === "/" ? "" : subpath.replace(/\/+$/, "");
  let opts: Record<string, string>;
  if (nas.type === "smb") {
    const pw = nas.passwordFile ? (readSecretFile(nas.passwordFile) ?? "") : "";
    const o = [
      nas.user ? `username=${smbEscape(nas.user)}` : "guest",
      ...(nas.user ? [`password=${smbEscape(pw)}`] : []),
      ...(nas.domain ? [`domain=${smbEscape(nas.domain)}`] : []),
      `vers=${nas.version}`,
      `uid=${c.storage.uid}`,
      `gid=${c.storage.gid}`,
      "file_mode=0664",
      "dir_mode=0775",
      "noperm",
    ];
    opts = { type: "cifs", device: `//${nas.server}/${nas.share.replace(/^\/+|\/+$/g, "")}${sub}`, o: o.join(",") };
  } else {
    opts = {
      type: "nfs",
      device: `:${nas.export.replace(/\/+$/, "")}${sub}`,
      // v3 locks need rpc.statd on the host, which a Docker-only host lacks; nothing on the NAS needs NFS locks
      // (the services' databases live in Docker volumes)
      o: `addr=${nas.server},nfsvers=${nas.version},rw,hard,noatime${nas.version.startsWith("3") ? ",nolock" : ""}`,
    };
  }
  const hash = createHash("sha256").update(JSON.stringify(opts)).digest("hex").slice(0, 8);
  return { name: `loge-nas-${role}-${hash}`, driverOpts: opts };
}

/** cifs option values: a comma is written as two commas. */
const smbEscape = (v: string) => v.replaceAll(",", ",,");

function readSecretFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Hide passwords in mount errors (Docker repeats the full option string). */
export const redactMountError = (s: string) => s.replace(/(password=)(?:[^,]|,,)*/g, "$1***");
