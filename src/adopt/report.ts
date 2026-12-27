import type { Service } from "../catalog.ts";
import {
  ADOPTABLE,
  type Adoptable,
  adoptProblems,
  type Config,
  downloadClient,
  downloadsAdopted,
  storageLayout,
} from "../config.ts";
import { Secrets } from "../ctx.ts";
import type { ContainerSummary } from "../docker.ts";
import { arrApps } from "../plugins/meta.ts";
import { selfId } from "../reconcile.ts";
import type { Store } from "../secrets.ts";
import {
  type AdoptDocker,
  facts,
  type Inspect,
  inspectFull,
  isLoge,
  type Kind,
  kindOf,
  mapPath,
  nameOf,
  type Route,
  routeOf,
  seerrName,
  TITLES,
} from "./inspect.ts";

const routeText = (r: Route, connect: boolean, id: string, port: number) =>
  r.onLoge
    ? `on the loge network as ${r.onLoge}:${port}`
    : connect && r.canConnect
      ? `connected to the loge network as ${id}:${port}`
      : r.hostPort
        ? `through host port ${r.hostPort}`
        : r.canConnect
          ? "not reachable without the loge network (no published port)"
          : "not reachable (no published port, and its network mode cannot be joined)";

// ------------------------------------------------------------------ the report (read-only)

export interface Found {
  name: string;
  kind: Kind;
  title: string;
  image: string;
  state: string;
  /** Compose project/service, when Compose created it */
  compose?: string;
  networks: string[];
  ports: string[];
  mounts: string[];
  adoptable: boolean;
  /** `saved`: Loge cannot read a key from the container, but the user pasted one and it is stored */
  key?: { ok: boolean; detail: string; saved?: boolean };
  route?: Route & { port: number };
  /** why Loge cannot adopt this one although its kind is adoptable */
  blocked?: string;
}

export interface AdoptReport {
  found: Found[];
  /** first match per adoptable service: what the panel ticks by default */
  suggested: NonNullable<Config["adopt"]>;
  /** the adoption the rest of the report describes: the given choice, else loge.yaml's, else the suggestion */
  adopt: NonNullable<Config["adopt"]>;
  /** loge.yaml's adoption as saved */
  configured: NonNullable<Config["adopt"]>;
  /** Loge's own containers with this adoption (and whether they exist already) */
  add: { id: string; exists: boolean }[];
  /** what Loge changes inside adopted containers */
  changes: string[];
  problems: string[];
  /** host ports Loge's own services need with this adoption that a running container of the user's holds already */
  clashes: PortClash[];
}

/** State key: the container the user pasted the stored Jellyfin key for (the panel writes it with the key). */
export const JELLYFIN_KEY_FOR = "panel.jellyfinKeyFor";

export interface PortClash {
  port: number;
  /** set when Loge binds the port on this address only (the listeners for Tailscale) */
  address?: string;
  /** the user's container that holds the port */
  container: string;
  /** Loge's service that needs it ("caddy" for 80/443 with an own domain) */
  service: string;
  /** set when that container is of a kind Loge can use instead of its own */
  kind?: Adoptable;
}

interface Bind {
  /** undefined: every address */
  address?: string;
  port: number;
}

const everywhere = (ip: string | undefined) => !ip || ip === "0.0.0.0" || ip === "::";
/** Two binds collide on the same port when one of them takes every address, or both take the same one. */
const collide = (a: Bind, b: Bind) => a.port === b.port && (!a.address || !b.address || a.address === b.address);

/** Host ports a service binds: a bare port on every address, "address:port" on that address only. */
const hostBinds = (s: Service): Bind[] => [
  ...(s.hostPort && s.port ? [{ port: s.hostPort }] : []),
  ...Object.keys(s.ports ?? {}).flatMap((k): Bind[] => {
    const m = /^(?:\[?(.+?)\]?:)?(\d+)$/.exec(k);
    if (!m?.[2]) return [];
    return [{ port: Number(m[2]), ...(everywhere(m[1]) ? {} : { address: m[1] }) }];
  }),
];

/**
 * Which of the host ports Loge's own services need are held by running containers that are not Loge's. Apply would fail
 * on them at the container's start ("port is already allocated"); the report says so before.
 */
export function portClashes(own: Service[], others: ContainerSummary[], found: Found[]): PortClash[] {
  const held: (Bind & { name: string })[] = [];
  for (const o of others) {
    if (o.State !== "running") continue;
    const name = (o.Names[0] ?? o.Id.slice(0, 12)).replace(/^\//, "");
    for (const p of o.Ports ?? [])
      if (p.PublicPort && p.Type === "tcp")
        held.push({ port: p.PublicPort, name, ...(everywhere(p.IP) ? {} : { address: p.IP }) });
  }
  // on the host network a container publishes nothing: its service port is a host port. `hostPort` is that port, or
  // the published one, as the container's own description has it.
  for (const f of found)
    if (f.state === "running" && f.route?.hostPort && !held.some((h) => h.port === f.route?.hostPort))
      held.push({ port: f.route.hostPort, name: f.name });
  const out: PortClash[] = [];
  for (const svc of own) {
    for (const bind of hostBinds(svc)) {
      const container = held.find((h) => collide(bind, h))?.name;
      if (!container || out.some((x) => x.port === bind.port && x.address === bind.address)) continue;
      // Caddy holds the LAN ports of the services behind it
      const service = svc.id === "caddy" ? (own.find((x) => x.lanPort === bind.port)?.id ?? "caddy") : svc.id;
      const f = found.find((x) => x.name === container);
      const kind = f?.adoptable && f.kind === service && !f.blocked ? (f.kind as Adoptable) : undefined;
      out.push({ ...bind, container, service, ...(kind ? { kind } : {}) });
    }
  }
  return out.sort((a, b) => a.port - b.port);
}
/** What the user sees for a service of Loge's own. */
const OWN_TITLES: Record<string, string> = { ...TITLES, caddy: "Caddy (for your domain)" };

function clashText(c: PortClash): string {
  const own = OWN_TITLES[c.service] ?? c.service;
  const port = c.address ? `${c.address}:${c.port}` : `${c.port}`;
  return c.kind
    ? `Port ${port} on this host is taken by your ${TITLES[c.kind]} (${c.container}). Loge's own ${own} needs that port, so Install would fail for it. Pick yours above, or stop it (or move it to another port) first.`
    : `Port ${port} on this host is taken by the container ${c.container}. Loge's own ${own} needs that port, so Install would fail for it. Stop that container, or move it to another port, first.`;
}

/** Every container on this host that is not Loge's, with what it is by image. */
export async function scan(
  docker: AdoptDocker,
): Promise<{ found: Found[]; inspects: Map<string, Inspect>; others: ContainerSummary[] }> {
  const me = selfId();
  const all = await docker.listContainers();
  const found: Found[] = [];
  const inspects = new Map<string, Inspect>();
  const others: ContainerSummary[] = [];
  for (const c of all) {
    if (isLoge(c.Labels) || c.Id === me || c.Id.startsWith(me)) continue;
    others.push(c);
    // Docker lists the image by its id once the tag moved on; the container's own config keeps the name
    let kind = kindOf(c.Image);
    let i: Inspect | undefined;
    if (!kind) {
      if (!/^(sha256:)?[0-9a-f]{12,64}$/.test(c.Image)) continue;
      i = await inspectFull(docker, c.Id).catch(() => undefined);
      kind = i ? kindOf(i.Config.Image) : undefined;
      if (!kind) continue;
    }
    i ??= await inspectFull(docker, c.Id).catch(() => undefined);
    if (!i) continue;
    const name = nameOf(i);
    inspects.set(name, i);
    const lab = i.Config.Labels ?? {};
    const project = lab["com.docker.compose.project"];
    const adoptable = (ADOPTABLE as readonly string[]).includes(kind);
    const f: Found = {
      name,
      kind,
      title: kind === "seerr" ? seerrName(i.Config.Image) : TITLES[kind],
      image: i.Config.Image,
      state: i.State.Status,
      ...(project ? { compose: `${project}/${lab["com.docker.compose.service"] ?? "?"}` } : {}),
      networks: Object.keys(i.NetworkSettings?.Networks ?? {}).length
        ? Object.keys(i.NetworkSettings?.Networks ?? {})
        : [i.HostConfig?.NetworkMode ?? "?"],
      ports: Object.entries(i.NetworkSettings?.Ports ?? {}).flatMap(([p, b]) =>
        (b ?? []).length
          ? (b ?? []).map((x) => `${p} → ${x.HostIp || "0.0.0.0"}:${x.HostPort}`)
          : [`${p} (not published)`],
      ),
      mounts: (i.Mounts ?? []).map(
        (m) =>
          `${m.Type === "volume" ? `volume ${m.Name}` : m.Source} → ${m.Destination}${m.RW === false ? " (ro)" : ""}`,
      ),
      adoptable,
    };
    if (adoptable) {
      const fx = await facts(docker, kind as Adoptable, i);
      f.key = { ok: fx.keys.length > 0, detail: fx.keys.length ? `readable (from ${fx.keyFrom})` : fx.keyFrom };
      f.route = { ...routeOf(i, fx.port), port: fx.port };
      if (fx.blocked) f.blocked = fx.blocked;
    }
    found.push(f);
  }
  found.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  return { found, inspects, others };
}

/**
 * First running match per adoptable service, as far as the mix rules allow it (adoptProblems): Sonarr/Radarr/Prowlarr only
 * with a Jellyfin and as a whole, the requests app only with that Jellyfin, Bazarr only with the user's Sonarr/Radarr.
 */
export function suggest(found: Found[], c?: Pick<Config, "plugins" | "content">): NonNullable<Config["adopt"]> {
  const out: NonNullable<Config["adopt"]> = {};
  for (const id of ADOPTABLE) {
    const f = found.find((x) => x.kind === id && x.state === "running" && !x.blocked);
    if (f) out[id] = { container: f.name, connect: true };
  }
  if (!out.jellyfin || (c && !c.plugins.includes("downloads"))) {
    delete out.sonarr;
    delete out.radarr;
    delete out.prowlarr;
  }
  // adopting half of the download side is refused (adoptProblems): offer all of it or none
  if (c && (out.sonarr || out.radarr) && arrApps(c.content).some((a) => !out[a])) {
    delete out.sonarr;
    delete out.radarr;
    delete out.prowlarr;
  }
  if (!out.jellyfin || (c && !c.plugins.includes("requests"))) delete out.seerr;
  if (!(out.sonarr || out.radarr) || (c && !c.plugins.includes("subtitles"))) delete out.bazarr;
  return out;
}

/**
 * What Loge would do with this host's containers: read-only. With a config, also which containers Loge would add and
 * what it would change in the adopted ones; `services` is passed in (plugins/index.ts) to keep this module light.
 */
export async function adoptReport(
  docker: AdoptDocker,
  config: Config | undefined,
  store: Store,
  services: (c: Config, s: Secrets) => Service[],
  /** describe this adoption instead (the panel's choice before it is saved) */
  choice?: Config["adopt"],
): Promise<AdoptReport> {
  const { found, others } = await scan(docker);
  const suggested = suggest(found, config);
  const adopt = choice ?? (config && Object.keys(config.adopt ?? {}).length ? (config.adopt ?? {}) : suggested);
  const problems: string[] = [];
  const changes: string[] = [];
  let add: AdoptReport["add"] = [];
  let clashes: PortClash[] = [];

  for (const id of ADOPTABLE) {
    const all = found.filter((f) => f.kind === id);
    if (all.length > 1)
      problems.push(
        `${all.length} ${TITLES[id]} containers (${all.map((f) => f.name).join(", ")}): Loge adopts ${adopt[id]?.container ?? "none of them"}; pick another one if that is wrong.`,
      );
    const a = adopt[id];
    if (!a) continue;
    const f = found.find((x) => x.name === a.container);
    if (!f) {
      problems.push(`${TITLES[id]}: there is no container ${a.container} on this host (any more).`);
      continue;
    }
    if (f.kind !== id) problems.push(`${a.container} runs ${f.image}, which is not ${TITLES[id]}.`);
    if (f.state !== "running")
      problems.push(
        `${a.container} is ${f.state}: start it yourself; Loge never starts a container it did not create.`,
      );
    if (f.blocked) problems.push(`${a.container}: ${f.blocked}.`);
    // a Jellyfin key the user pasted for this container is stored with Loge's secrets: nothing left to ask for. A
    // stored key alone does not say that: it may be the one of Loge's own Jellyfin, or of another container.
    if (
      f.key &&
      !f.key.ok &&
      id === "jellyfin" &&
      store.hasSecret("jellyfin.apikey") &&
      store.get<string>(JELLYFIN_KEY_FOR) === f.name
    )
      f.key = { ok: false, detail: "saved in Loge (you pasted it)", saved: true };
    else if (f.key && !f.key.ok) problems.push(`${TITLES[id]} (${a.container}): API key ${f.key.detail}.`);
    const r = f.route;
    if (r && !r.onLoge && !(a.connect && r.canConnect) && !r.hostPort)
      problems.push(
        `${a.container}: Loge cannot reach it. Let Loge connect it to its network, or publish port ${r.port}.`,
      );
    if (r && !r.onLoge && a.connect && r.canConnect)
      changes.push(
        `connect ${a.container} to the loge network as "${id}" (no restart; undo: docker network disconnect loge ${a.container})`,
      );
  }

  if (config) {
    const c: Config = { ...config, adopt };
    for (const p of adoptProblems(c)) problems.push(`${p}.`);
    const managed = await docker.listContainers("loge.managed=true");
    const has = (id: string) => managed.some((m) => m.Labels["loge.service"] === id);
    const ro = new Secrets(store, c);
    const own = services(c, ro);
    add = own.map((s) => ({ id: s.id, exists: has(s.id) }));
    clashes = portClashes(own, others, found);
    for (const x of clashes) problems.push(clashText(x));
    for (const id of Object.keys(adopt))
      if (has(id))
        problems.push(
          `Loge's own ${id} (loge-${id}) is stopped once you adopt ${adopt[id as Adoptable]?.container} (its data is kept).`,
        );
    if (adopt.jellyfin) {
      changes.push(`Jellyfin: add an API key named "loge" (Dashboard → API Keys)`);
      // Loge's own Seerr becomes owner by signing in to Jellyfin; your own Seerr has its owner already
      if (c.plugins.includes("requests") && !adopt.seerr)
        changes.push(
          `Jellyfin: add the user ${c.admin.user} (administrator) for Seerr, unless it exists with Loge's password`,
        );
      if (c.profiles?.length)
        changes.push(
          `Jellyfin: add the accounts ${c.profiles.map((p) => p.name).join(", ")} for your profiles, unless Loge made them before; your own users stay as they are`,
        );
      const jr = found.find((f) => f.name === adopt.jellyfin?.container)?.route;
      if (c.plugins.includes("streaming") && jr && !jr.onLoge && !(adopt.jellyfin.connect && jr.canConnect))
        problems.push(
          "Streaming: Gelato in your Jellyfin reaches AIOStreams only on the loge network; allow Loge to connect your Jellyfin.",
        );
      if (c.plugins.includes("streaming"))
        changes.push(
          "Jellyfin: turn off automatic plugin updates, install the Gelato plugin and restart Jellyfin once through its own API (as Dashboard → Restart does), add the libraries Movies (Stream) and Shows (Stream)",
        );
      if (c.plugins.includes("downloads") && !downloadsAdopted(c)) {
        const j = found.find((f) => f.name === adopt.jellyfin?.container);
        const mounts = j ? ((await inspectFull(docker, j.name))?.Mounts ?? []) : [];
        const st = storageLayout(c);
        const apps = arrApps(c.content);
        const paths = [...(apps.includes("radarr") ? [st.movies] : []), ...(apps.includes("sonarr") ? [st.tv] : [])];
        const mapped = paths.map((p) => mapPath(st.mounts, mounts, p));
        if (mapped.some((m) => !m))
          problems.push(
            `Your Jellyfin (${adopt.jellyfin.container}) does not see Loge's media folder ${c.storage.media}, so what Loge downloads would not show up. Use a media folder it mounts (${
              mounts
                .filter((m) => m.Type === "bind")
                .map((m) => m.Source)
                .join(", ") || "none"
            }), or let Loge run its own Jellyfin.`,
          );
        else changes.push(`Jellyfin: add the libraries ${mapped.join(" and ")} for what Loge downloads`);
      }
    }
    if (adopt.prowlarr)
      changes.push(
        "Prowlarr: add the indexers you pick on Sources, and remove those again when you untick them (your own stay as they are)",
      );
    const apps = arrApps(c.content);
    const names = apps.map((a) => TITLES[a]).join(" and ");
    /** an adopted container that is not on the loge network after this run reaches Loge's containers by no name */
    const offNetwork = (id: Adoptable) => {
      const r = found.find((f) => f.name === adopt[id]?.container)?.route;
      return !!r && !r.onLoge && !(adopt[id]?.connect && r.canConnect);
    };
    if (adopt.seerr && c.plugins.includes("requests")) {
      const title = found.find((f) => f.name === adopt.seerr?.container)?.title ?? TITLES.seerr;
      if (c.plugins.includes("downloads") && apps.length) {
        changes.push(
          `${title}: add ${downloadsAdopted(c) ? "your" : "Loge's"} ${names} as a server named "… (Loge)", unless one of its servers already is that one (found by its API key). Its other servers, users, libraries and settings stay as they are`,
        );
        if (!downloadsAdopted(c))
          changes.push(
            `${title}: switch the libraries "Movies (Loge)" and "Shows (Loge)" on, so what Loge downloads counts as available there`,
          );
        if (!downloadsAdopted(c) && offNetwork("seerr"))
          problems.push(
            `${adopt.seerr.container} reaches Loge's own ${names} only on the loge network: allow Loge to connect it.`,
          );
      }
    }
    if (adopt.bazarr && c.plugins.includes("subtitles") && apps.length)
      changes.push(
        `Bazarr: connect it to your ${names} where it is connected to none yet. A connection it has, its languages, providers and login stay as they are${adopt.bazarr.languageProfile ? '. If it has no language profile at all, add the profile "Loge" as the default for new series and films' : ""}`,
      );
    for (const f of found) {
      const taken = Object.values(adopt).some((v) => v?.container === f.name);
      if (f.kind === "seerr" && !taken && !adopt.seerr && c.plugins.includes("requests"))
        problems.push(
          `You already run ${f.name} (${f.title}); Loge adds its own Seerr next to it. ${
            f.blocked
              ? `${f.blocked}, or switch Requests off on "What for" if you keep yours`
              : adopt.jellyfin
                ? 'Pick it above to use yours instead, or switch Requests off on "What for"'
                : 'Loge can use yours together with your Jellyfin; or switch Requests off on "What for" if you keep yours'
          }.`,
        );
      if (f.kind === "bazarr" && !taken && !adopt.bazarr && c.plugins.includes("subtitles") && !downloadsAdopted(c))
        problems.push(
          `You already run Bazarr (${f.name}); Loge adds its own next to it, for its own ${names}. Switch Subtitles off if you keep only yours.`,
        );
      if (f.kind === "qbittorrent" && c.plugins.includes("downloads") && !downloadsAdopted(c))
        problems.push(
          `${f.name} (qBittorrent) stays as it is: Loge's own Sonarr and Radarr use their own ${downloadClient(c) === "rdtclient" ? "rdt-client" : "qBittorrent"} (Loge cannot read the login of yours).`,
        );
    }
    if (downloadsAdopted(c) && c.plugins.includes("subtitles") && !adopt.bazarr)
      problems.push(
        found.some((f) => f.kind === "bazarr")
          ? "Subtitles: pick your Bazarr above; Loge adds no Bazarr of its own to your Sonarr/Radarr (it would need their folders)."
          : "Subtitles: Loge adds no Bazarr of its own to your Sonarr/Radarr (it would need their folders); run your own, or switch Subtitles off.",
      );
  }
  return { found, suggested, adopt, configured: config?.adopt ?? {}, add, changes, problems, clashes };
}

/** The report as text for `loge adopt`. */
export function formatReport(r: AdoptReport): string {
  const out: string[] = [];
  if (!r.found.length)
    out.push("No Jellyfin, Sonarr, Radarr, Prowlarr, qBittorrent, Bazarr or Seerr containers besides Loge's.");
  for (const f of r.found) {
    const a = Object.entries(r.adopt).find(([, v]) => v?.container === f.name)?.[0];
    out.push(
      `${f.name}: ${f.title}, ${f.image}, ${f.state}${f.compose ? `, Compose ${f.compose}` : ""}`,
      `  networks ${f.networks.join(", ")}; ports ${f.ports.join(", ") || "none"}`,
      ...f.mounts.map((m) => `  mount ${m}`),
    );
    if (f.key) out.push(`  API key ${f.key.detail}`);
    if (f.route)
      out.push(
        `  Loge reaches it ${routeText(f.route, r.adopt[f.kind as Adoptable]?.connect ?? true, f.kind, f.route.port)}`,
      );
    out.push(
      `  → ${a ? `adopt as ${a}` : f.blocked ? `not adoptable: ${f.blocked}` : f.adoptable ? "not adopted" : "left as it is (Loge does not adopt this kind)"}`,
    );
  }
  if (Object.keys(r.adopt).length) {
    out.push("", "adopt: section for loge.yaml:", "adopt:");
    for (const [id, v] of Object.entries(r.adopt))
      out.push(`  ${id}: { container: ${v?.container}, connect: ${v?.connect} }`);
  }
  if (r.add.length)
    out.push("", `Loge's own containers: ${r.add.map((a) => `${a.id}${a.exists ? "" : " (new)"}`).join(", ")}`);
  if (r.changes.length) out.push("", "Loge would change in your containers:", ...r.changes.map((c) => `  - ${c}`));
  if (r.problems.length) out.push("", "Check first:", ...r.problems.map((p) => `  - ${p}`));
  out.push(
    "",
    "Nothing was changed. Loge never pulls, recreates, stops, restarts or removes a container it did not create.",
  );
  return out.join("\n");
}
