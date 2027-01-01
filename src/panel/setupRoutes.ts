import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { dnsCheck, frontDoor, lanAddress, portCheck } from "../access.ts";
import { known } from "../addresses.ts";
import { adoptReport, endpoints, gateway } from "../adopt.ts";
import { versions } from "../catalog.ts";
import { type Config, DEFAULT_HOSTS, hostProblems, isAdopted, parseConfig, tailscaleSchema } from "../config.ts";
import { Secrets } from "../ctx.ts";
import { discovery } from "../discovery.ts";
import { onSynology } from "../docker.ts";
import { detect } from "../hardware.ts";
import { http } from "../http.ts";
import { acquireRunLock, LockedError } from "../lock.ts";
import { listNas, NFS_VERSIONS, nfsExports, SERVER_RE, SMB_VERSIONS, smbShares } from "../nas.ts";
import { serverId } from "../player/server-id.ts";
import { pluginHosts, services, siteHosts } from "../plugins/index.ts";
import { TITLES as SITE_TITLES, servePanelTarget, entries as tailnetEntries } from "../plugins/tailnet.ts";
import { Store } from "../secrets.ts";
import {
  absentWarning,
  browse,
  checkStorage,
  FOLDERS_KEY,
  foreignOwnerWarning,
  looseWarning,
  STORAGE_KNOWN_KEY,
  sharedRootWarning,
  suggestedOwner,
  suggestMedia,
} from "../storage.ts";
import * as ts from "../tailscale.ts";
import { SESSION } from "../wire/player.ts";
import { panelPortOf } from "./port.ts";
import { type Env, type Routes, S, secretsIn, v } from "./routes.ts";

const server = z.string().trim().max(253).regex(SERVER_RE, "a host name or IP address");

/** With Loge's Caddy already on 80/443, ask Caddy itself (it answers port 80 with a redirect to HTTPS). */
async function caddyCheck(hosts: string[]): Promise<{ host: string; ok: boolean; detail: string }[]> {
  return Promise.all(
    hosts.map(async (host) => {
      try {
        const r = await http(`http://${host}/`, { timeoutMs: 5000 });
        const caddy = /caddy/i.test(r.headers.get("server") ?? "");
        return {
          host,
          ok: caddy,
          detail: caddy ? "Loge's Caddy answers on port 80" : `something else answers (${r.status})`,
        };
      } catch (e) {
        const code = (e as { cause?: { code?: string } }).cause?.code ?? (e as Error).message;
        return { host, ok: false, detail: `not reachable (${code})` };
      }
    }),
  );
}

export function setupRoutes({
  desired,
  store,
  docker,
  dataDir,
  requireUser,
  need,
  panelPort = panelPortOf(docker),
}: Routes) {
  /** The saved SMB password, but only for the login it was saved for: never sent to another server or user. */
  const savedNasPassword = (server: string, user: string): string | undefined => {
    const nas = (desired.raw().storage as { nas?: { type?: string; server?: string; user?: string } } | undefined)?.nas;
    if (nas?.type !== "smb" || nas.server !== server || (nas.user ?? "") !== user) return undefined;
    return store.hasSecret("nas.pass") ? store.secret("nas.pass") : undefined;
  };
  /** A storage section with typed secrets as `.trial` files (see Desired.trial), and the same rule for the saved password. */
  const trialStorage = (storage: Config["storage"], secrets: z.infer<typeof secretsIn>): Config => {
    const raw = desired.trial({ storage }, secrets);
    const nas = (raw.storage as { nas?: { type?: string; server?: string; user?: string; passwordFile?: string } }).nas;
    if (nas?.type === "smb" && !secrets?.nasPassword && !savedNasPassword(nas.server ?? "", nas.user ?? ""))
      delete nas.passwordFile;
    return parseConfig({ ...raw, version: 1 }, "storage");
  };

  const LAN_WAIT_MS = 4_000;
  /** asked through a helper container, so kept: an address for ten minutes, "none" for one */
  let lanSeen: { until: number; ip: Promise<string | null> } | undefined;
  const lan = () => {
    if (!lanSeen || Date.now() > lanSeen.until) {
      const seen = { until: Date.now() + 10 * 60_000, ip: lanAddress(docker) };
      void seen.ip.then((ip) => {
        if (!ip) seen.until = Date.now() + 60_000;
      });
      lanSeen = seen;
    }
    // the page does not wait long for it: a slow Docker answers "unknown" now, and the address on a later visit
    return Promise.race([lanSeen.ip, new Promise<null>((r) => setTimeout(r, LAN_WAIT_MS, null).unref())]);
  };

  return (
    new Hono<Env>()
      // ---------------------------------------------------------------- storage, access, hardware
      .get("/browse", requireUser, v("query", z.object({ path: z.string().max(4096).default("/") })), async (c) =>
        c.json(await browse(docker, c.req.valid("query").path)),
      )
      // what the storage page says differently on a Synology (the guide, DSM's users)
      .get("/storage/host", requireUser, async (c) => c.json({ synology: await onSynology(docker) }))
      // the media folder that fits this host, before one is chosen
      .get("/storage/suggest", requireUser, async (c) => c.json(await suggestMedia(docker)))
      .post(
        "/storage/test",
        requireUser,
        v("json", z.object({ storage: S.storage, secrets: secretsIn })),
        async (c) => {
          const b = c.req.valid("json");
          let cfg: Config;
          try {
            cfg = trialStorage(b.storage, b.secrets);
          } catch (e) {
            const msg = (e as Error).message;
            const lines = [{ ok: false, text: msg }];
            return c.json({ ok: false, lines, error: msg, warning: null, loose: null, owner: null });
          }
          // Nothing is saved yet: what the test makes goes again. While something else runs it stays, as it always did.
          let lock: ReturnType<typeof acquireRunLock> | undefined;
          try {
            lock = acquireRunLock(dataDir, "storage test");
          } catch (e) {
            if (!(e instanceof LockedError)) throw e;
          }
          const known = store.get(FOLDERS_KEY);
          const res = await checkStorage(docker, cfg, undefined, { known, tidy: !!lock, loose: true }).finally(() =>
            lock?.release(),
          );
          // the top of a share that already holds a library: say so before anything is installed on it
          const warning =
            sharedRootWarning(cfg, res, store.get<string>(STORAGE_KNOWN_KEY)) ?? (res.ok && absentWarning(res)) ?? null;
          // folders with files that belong to someone else: left as they are, with the owner the panel can offer
          const note = foreignOwnerWarning(cfg, res, await onSynology(docker));
          // (a failed write test says it in its error already.) No owner to offer when it is root's, unreadable or
          // not the same for every folder.
          const owner = note ? { text: res.ok ? note : null, uidgid: suggestedOwner(res) } : null;
          const loose = looseWarning(cfg, res) ?? null;
          return c.json({
            ok: res.ok,
            lines: res.lines,
            error: res.error,
            hardlinks: res.hardlinks,
            warning,
            loose,
            owner,
          });
        },
      )
      // the storage dialogs: what a NAS offers, which version mounts, the folders on a share
      .post(
        "/storage/smb/shares",
        requireUser,
        v(
          "json",
          z.object({ server, user: z.string().max(200), domain: z.string().max(200).optional(), secrets: secretsIn }),
        ),
        async (c) => {
          const b = c.req.valid("json");
          const password = b.secrets?.nasPassword || savedNasPassword(b.server, b.user);
          try {
            return c.json({ shares: await smbShares({ ...b, password }) });
          } catch (e) {
            throw new HTTPException(400, { message: (e as Error).message });
          }
        },
      )
      .post("/storage/nfs/exports", requireUser, v("json", z.object({ server })), async (c) => {
        try {
          return c.json({ exports: await nfsExports(c.req.valid("json").server) });
        } catch (e) {
          throw new HTTPException(400, { message: (e as Error).message });
        }
      })
      .post(
        "/storage/nas/list",
        requireUser,
        v(
          "json",
          z.object({
            storage: S.storage,
            secrets: secretsIn,
            path: z.string().max(4096).default("/"),
            /** try the versions newest first instead of the one in `storage` */
            findVersion: z.boolean().default(false),
          }),
        ),
        async (c) => {
          const b = c.req.valid("json");
          try {
            const cfg = trialStorage(b.storage, b.secrets);
            const nas = cfg.storage.nas;
            if (!nas) throw new Error("no NAS in this storage section");
            const all = nas.type === "smb" ? SMB_VERSIONS : NFS_VERSIONS;
            return c.json(await listNas(docker, cfg, b.path, b.findVersion ? all : [nas.version]));
          } catch (e) {
            throw new HTTPException(400, { message: (e as Error).message });
          }
        },
      )
      .post("/access/check", requireUser, v("json", z.object({ access: S.access, secrets: secretsIn })), async (c) => {
        const b = c.req.valid("json");
        let cfg: Config;
        try {
          cfg = parseConfig(desired.trial({ access: b.access }, b.secrets), "access");
          const names = hostProblems(cfg);
          if (names.length) throw new Error(names.join("; "));
        } catch (e) {
          throw new HTTPException(400, { message: (e as Error).message });
        }
        const hosts = siteHosts(cfg).map((h) => h.host);
        if (!hosts.length) throw new HTTPException(400, { message: "no domain" });
        const caddy = await docker.inspect("loge-caddy");
        // since UX4 Caddy runs in LAN mode too, on the services' ports only
        const on80 = caddy?.State.Running && !!caddy.HostConfig?.PortBindings?.["80/tcp"];
        const [dns, ports] = await Promise.all([
          dnsCheck(hosts),
          on80 ? caddyCheck(hosts) : portCheck(docker, versions.images.helper as string, hosts),
        ]);
        return c.json({ dns, ports });
      })
      // who holds ports 80/443 on this host, and whether a reverse proxy runs here (read-only)
      // and this host's address on the LAN, for the addresses the pages show when the panel is open on the host itself
      // `gateway`: with `lan` the addresses a proxy on this host reaches the player from. The first for one in a container
      // or one that is pointed at localhost, the second for one that runs on the host itself. Null before the first Apply.
      .get("/access/front", requireUser, async (c) => {
        const own = gateway(docker).catch(() => undefined);
        return c.json({ ...(await frontDoor(docker)), lan: await lan(), gateway: (await own) ?? null });
      })
      // every site Loge publishes and the host port it is on; the download apps stay at home and are not listed
      .get("/access/targets", requireUser, async (c) => {
        const cfg = need();
        const svcs = services(cfg, new Secrets(store, cfg));
        const portOf = (id: string): number | null => {
          if (isAdopted(cfg, id)) {
            // as the last Apply found it, and only if it is still the container the config names
            const e = endpoints(store)[id as keyof Config["adopt"]];
            return e && e.name === cfg.adopt[id as keyof Config["adopt"]]?.container ? (e.lanPort ?? null) : null;
          }
          const s = svcs.find((x) => x.id === id);
          return s?.hostPort ?? s?.lanPort ?? null;
        };
        const site = (key: keyof typeof DEFAULT_HOSTS, port: number | null) => ({
          key,
          title: SITE_TITLES[key],
          port,
          /** its name below the user's domain unless they pick another */
          host: DEFAULT_HOSTS[key],
        });
        return c.json([
          ...pluginHosts(cfg).map((h) => site(h.key, portOf(h.service))),
          site("panel", await panelPort()),
        ]);
      })
      // whether Loge's apps find this server by themselves in the home network
      .get("/access/discovery", requireUser, async (c) => {
        const cfg = desired.current();
        return c.json(cfg?.plugins.includes("player") ? await discovery(docker, cfg) : null);
      })
      // for the code that brings an app to this server: what the last Apply set up, and no secret
      .get("/access/app", requireUser, (c) =>
        c.json(
          desired.current()?.plugins.includes("player") && store.hasSecret(SESSION)
            ? { serverId: serverId(store.secret(SESSION)), addresses: known(store) }
            : null,
        ),
      )
      // Tailscale on the host: usable?, and what Loge would add to its Serve config (nothing is changed here)
      .post(
        "/access/tailscale",
        requireUser,
        v("json", z.object({ tailscale: tailscaleSchema.optional() })),
        async (c) => {
          const want = tailscaleSchema.parse(c.req.valid("json").tailscale ?? {});
          const det = await ts.detect(docker, want.socket);
          const base = desired.current();
          if (!det.ok || !det.name || !det.socket || !base)
            return c.json({ ...det, entries: [], conflicts: [] as string[] });
          const cfg: Config = {
            ...base,
            access: { ...base.access, mode: "tailscale", tailscale: { ...want, socket: det.socket } },
          };
          const list = tailnetEntries(
            cfg,
            pluginHosts(cfg),
            services(cfg, new Secrets(store, cfg)),
            servePanelTarget(await ts.selfContainer(docker)),
          );
          const api = await ts.localApi(docker, det.socket);
          const owned = store.get<ts.Owned>(ts.OWNED_KEY);
          const p = ts.plan((await ts.serveConfig(api)).config, det.name, list, owned);
          const name = det.name;
          return c.json({
            ...det,
            entries: list.map((e) => ({ key: e.key, title: e.title, url: ts.urlOf(name, e.port), target: e.target })),
            conflicts: p.conflicts,
          });
        },
      )
      .get("/hardware", requireUser, async (c) => c.json(await detect(docker)))

      // ---------------------------------------------------------------- an existing stack (read-only report)
      .get("/adopt", requireUser, async (c) =>
        c.json(await adoptReport(docker, desired.current(), new Store(dataDir, { readOnly: true }), services)),
      )
      // the same report for an adoption the user is choosing, before it is saved
      .post("/adopt/check", requireUser, v("json", z.object({ adopt: S.adopt })), async (c) =>
        c.json(
          await adoptReport(
            docker,
            desired.current(),
            new Store(dataDir, { readOnly: true }),
            services,
            c.req.valid("json").adopt,
          ),
        ),
      )
  );
}
