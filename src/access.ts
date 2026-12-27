// Caddy: in front of the services on their LAN ports (UX4, src/front.ts) and, with an own domain, in front of Jellyfin,
// Seerr and the panel with certificates from ACME.
import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { versions } from "./catalog.ts";
import { type Config, type HostKey, publicHost } from "./config.ts";
import type { Docker } from "./docker.ts";
import { FRONT, type Gate, type LanSite, SIGNIN_PREFIX, type TailnetSite } from "./front.ts";
import { HELPER_LABEL, helperLabels } from "./helpers.ts";
import { http, sleep } from "./http.ts";

/** Network alias of the controller itself, so Caddy can reach the panel. */
export const PANEL_ALIAS = "loge-panel";
export const PANEL_PORT = Number(process.env.LOGE_PORT ?? 8080);

/**
 * Set by the Caddy container's start command to the gateway of the loge network (its default route), the only peer whose
 * forwarded headers the listeners for Tailscale Serve believe.
 */
export const GATEWAY_ENV = "LOGE_GATEWAY";

/** The sites Caddy serves: each plugin's hosts (in plugin order), then the panel. Without names that cannot be used. */
export function hostnames(
  c: Config,
  hosts: { service: string; key: HostKey; target: string }[],
): { service: string; host: string; target: string }[] {
  const panel = { service: "panel", key: "panel" as const, target: `${PANEL_ALIAS}:${PANEL_PORT}` };
  return [...hosts, panel].flatMap(({ service, key, target }) => {
    const host = publicHost(c, key);
    return host ? [{ service, host, target }] : [];
  });
}

/**
 * The panel's session cookies never go on to a service: a service (or a compromised image) must not be able to take the
 * Loge session, which controls Docker. Its own cookies pass.
 */
const STRIP_PANEL_COOKIES = `header_up Cookie "(^|;\\s*)better-auth\\.[A-Za-z_]+=[^;]*" ""`;
/**
 * The player's session cookies (B2.3: `loge-player…`, `__Host-loge-player…` on HTTPS) reach the player and nothing else:
 * on one host name a browser sends them to every port, and another service must not be able to replay a household
 * member's player session.
 */
const STRIP_PLAYER_COOKIES = `header_up Cookie "(^|;\\s*)(__Host-)?loge-player[A-Za-z0-9._-]*=[^;]*" ""`;
export const PANEL = `${PANEL_ALIAS}:${PANEL_PORT}`;

/** What Tailscale Serve says about a visitor (who it is in the tailnet); a client could send the same headers itself. */
const IDENTITY = [
  "Tailscale-User-Login",
  "Tailscale-User-Name",
  "Tailscale-User-Profile-Pic",
  "Tailscale-Headers-Info",
];

/** For the player: the request shows signs of another proxy or a tunnel in front of Loge's Caddy (`FOREIGN_PROXY`). */
export const PROXIED_HEADER = "X-Loge-Proxied";
/** What such proxies set. No browser sends any of it by itself, and Caddy replaces the first three with its own. */
const FOREIGN_PROXY = [
  "X-Forwarded-For",
  "X-Forwarded-Host",
  "X-Forwarded-Proto",
  "X-Real-IP",
  "Forwarded",
  "CF-Connecting-IP",
  "True-Client-IP",
];

/**
 * Who the visitor is, as passed on to a service or the panel.
 * - On a listener for Tailscale Serve (`serve`): Serve is the only one who connects there, so its `X-Forwarded-For` is
 *   the visitor's tailnet address and its `Tailscale-User-*` headers are true. The address goes on as the one and only
 *   `X-Forwarded-For` entry; the identity headers pass.
 * - Everywhere else nothing a client sends counts: Caddy overwrites `X-Forwarded-For` with the address the connection
 *   came from (its default without trusted proxies; written out here so it does not depend on a default), and the
 *   identity headers are removed.
 */
const visitor = (serve: boolean): string[] =>
  serve
    ? ["header_up X-Forwarded-For {client_ip}"]
    : ["header_up X-Forwarded-For {remote_host}", ...IDENTITY.map((h) => `header_up -${h}`)];

/**
 * What the player's address shows while the player does not answer: it starts, or is being updated. Without it Caddy sends
 * an empty answer, which is a white page. Only for a page that is opened; the player's own requests keep the bare status
 * (player/src/features/player/away.ts). The page asks again by itself, without a script.
 */
const startingPage = (lang: string, title: string, text: string): string =>
  `<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="5"><title>Loge</title><style>html{color-scheme:dark;background:#0b0b0d;color:#f5f5f7;font:17px/1.5 system-ui,sans-serif}body{min-height:100vh;margin:0;display:grid;place-content:center;padding:24px;box-sizing:border-box;text-align:center}h1{font-size:26px;margin:0 0 8px}p{max-width:26em;margin:0 auto;color:#b4b4bd}</style><h1>${title}</h1><p>${text}</p></html>`;
const STARTING = {
  de: startingPage(
    "de",
    "Loge startet gerade",
    "Meist dauert das keine Minute. Diese Seite öffnet sich von selbst, sobald Loge da ist.",
  ),
  en: startingPage(
    "en",
    "Loge is starting",
    "This usually takes less than a minute. The page opens by itself as soon as Loge is there.",
  ),
};
const whileAway = (): string[] => [
  "handle_errors 502 503 504 {",
  "\t@page {",
  "\t\tmethod GET",
  "\t\tnot path /api/* /jf/*",
  "\t\theader Accept *text/html*",
  "\t}",
  "\t@german {",
  "\t\tmethod GET",
  "\t\tnot path /api/* /jf/*",
  "\t\theader Accept *text/html*",
  "\t\theader Accept-Language de*",
  "\t}",
  '\theader @page Content-Type "text/html; charset=utf-8"',
  "\theader @page Cache-Control no-store",
  "\theader @page Retry-After 5",
  `\trespond @german \`${STARTING.de}\` 503`,
  `\trespond @page \`${STARTING.en}\` 503`,
  "}",
];

/**
 * The body of a site: the sign-in page or the session check in front of the service, then the service itself.
 * `player`: the player is switched on, so its cookies are kept from every other service (without it the Caddyfile stays
 * as it was, and an update does not recreate Caddy).
 */
function siteBody(target: string, gate: Gate | undefined, encode: boolean, serve = false, player = false): string[] {
  const who = visitor(serve).map((l) => `\t${l}`);
  const noPlayer = player ? [`\t${STRIP_PLAYER_COOKIES}`] : [];
  const service = target.split(":")[0];
  const out = encode ? ["encode zstd gzip"] : [];
  // the panel itself (own domain, tailnet): its own cookies must reach it, the player's never
  if (target === PANEL) return [...out, `reverse_proxy ${target} {`, ...noPlayer, ...who, "}"];
  // the player: its own cookies, never the panel's; its internal paths are on another port Caddy never routes, and
  // answer 404 here as well. Behind Tailscale Serve the browser is on HTTPS but this listener is plain HTTP, so Caddy
  // would say `http`: the player would set a cookie without Secure and refuse a same-origin Origin of `https://…`.
  // Serve terminates TLS for every visitor, so on its listener the scheme is HTTPS (only here: the other services'
  // blocks stay as they were).
  if (gate === "player") {
    const to = (mark: string[]) => [
      `reverse_proxy ${target} {`,
      `\t${STRIP_PANEL_COOKIES}`,
      ...who,
      ...(serve ? ["\theader_up X-Forwarded-Proto https"] : []),
      ...mark,
      "}",
    ];
    const internal = "@internal path_regexp (?i)^/internal(/|$)";
    if (serve) return [...out, internal, "respond @internal 404", ...to([]), ...whileAway()];
    const handle = (matcher: string, lines: string[]) => [
      `handle ${matcher ? `${matcher} ` : ""}{`,
      ...lines.map((l) => `\t${l}`),
      "}",
    ];
    return [
      ...out,
      internal,
      ...handle("@internal", ["respond 404"]),
      // Another proxy or a tunnel in front: the visitor's address below is that proxy's, which looks like home. The
      // player is told that somebody else stands in between, and shows no profiles (src/player/household.ts). As a
      // `header_up` the mark is set after Caddy has removed the hop-by-hop headers, so it always arrives. Whatever is
      // not surely direct gets it.
      "@direct {",
      ...FOREIGN_PROXY.map((h) => `\tnot header ${h} *`),
      "}",
      ...handle("@direct", to([])),
      ...handle("", to([`\theader_up ${PROXIED_HEADER} 1`])),
      ...whileAway(),
    ];
  }
  const proxy = [`reverse_proxy ${target} {`, `\t${STRIP_PANEL_COOKIES}`, ...noPlayer, ...who, "}"];
  if (gate !== "session" && gate !== "signin") return [...out, ...proxy];
  const inner =
    gate === "signin"
      ? proxy
      : [
          // a browser the app sends to its own login page is signed in by Loge instead (?loge=0 shows the app's page)
          "@login {",
          "\tmethod GET",
          "\tpath /login",
          "\tnot query loge=0",
          "}",
          `redir @login ${SIGNIN_PREFIX}/signin?{query} 302`,
          `forward_auth ${PANEL} {`,
          `\turi /api/sso/verify?service=${service}`,
          ...who,
          "}",
          ...proxy,
        ];
  return [
    ...out,
    `handle ${SIGNIN_PREFIX}/* {`,
    `\treverse_proxy ${PANEL} {`,
    `\t\theader_up X-Loge-Service ${service}`,
    ...who.map((l) => `\t${l}`),
    "\t}",
    "}",
    "handle {",
    ...inner.map((l) => `\t${l}`),
    "}",
  ];
}

/** The gate of a site below the own domain: the player's always, the sign-in page only with Caddy on the LAN ports. */
const domainGate = (gate: Gate | undefined, lan: boolean): Gate | undefined =>
  gate === "player" ? "player" : gate === "signin" && lan ? "signin" : undefined;

const block = (address: string, body: string[]) => `${address} {\n${body.map((l) => `\t${l}`).join("\n")}\n}`;

export function caddyfile(
  c: Config,
  sites: { host: string; target: string; service?: string }[],
  lan: LanSite[] = [],
  tailnet: TailnetSite[] = [],
): { text: string; caRoot?: string } {
  const a = c.access;
  const player = c.plugins.includes("player");
  let caRoot: string | undefined;
  if (a.acme?.caRoot) {
    try {
      caRoot = readFileSync(a.acme.caRoot, "utf8");
    } catch {
      throw new Error(`access.acme.caRoot: cannot read ${a.acme.caRoot}`);
    }
  }
  const global = [
    ...(a.email ? [`email ${a.email}`] : []),
    ...(a.acme?.ca ? [`acme_ca ${a.acme.ca}`] : []),
    ...(caRoot ? ["acme_ca_root /etc/caddy/ca-root.pem"] : []),
    // The listeners for Tailscale Serve believe the forwarded headers of exactly one peer: the gateway of the loge
    // network, which is where a connection to a port published on the host's loopback comes from. A container on the
    // loge network that connects to the listener directly has its own address and is not believed. `strict` reads
    // X-Forwarded-For from the right, so a value the visitor sent before Serve added its own does not count either.
    ...tailnet.flatMap((t) => [
      `servers :${t.port} {`,
      `\ttrusted_proxies static {$${GATEWAY_ENV}}`,
      "\ttrusted_proxies_strict",
      "}",
    ]),
    // The address of a film in Loge's app carries a ticket (src/player/tickets.ts), and Caddy logs the address of every
    // request that fails.
    ...(player
      ? ["log default {", "\tformat filter {", "\t\trequest>uri regexp /jf/t/[^/?]+ /jf/t/***", "\t}", "}"]
      : []),
  ];
  const blocks = [
    ...sites.map((h) =>
      // own domain with Caddy in front (UX4): the sign-in page on Jellyfin's and Seerr's origin, no panel cookies; the
      // player as on its LAN port
      block(h.host, siteBody(h.target, domainGate(FRONT[h.service ?? ""], lan.length > 0), true, false, player)),
    ),
    // the LAN ports the services had before, plain HTTP like before
    ...lan.map((l) => block(`http://:${l.port}`, siteBody(l.target, l.gate, false, false, player))),
    // Tailscale Serve's way in (TAILNET_PORTS in src/front.ts). Anyone else who connects there (a container on the loge
    // network could) is not Serve: what it says about the visitor's identity is dropped, as on every other listener.
    ...tailnet.map((t) =>
      block(`http://:${t.port}`, [
        `@other not remote_ip {$${GATEWAY_ENV}}`,
        ...IDENTITY.map((h) => `request_header @other -${h}`),
        ...siteBody(t.target, t.gate, false, true, player),
      ]),
    ),
  ];
  const text = `${global.length ? `{\n\t${global.join("\n\t")}\n}\n\n` : ""}${blocks.join("\n\n")}\n`;
  return { text, caRoot };
}

export interface CheckLine {
  host: string;
  ok: boolean;
  detail: string;
}

/** Resolve each hostname through public resolvers (what an ACME server sees), not the LAN's DNS. */
export async function dnsCheck(hosts: string[], servers = ["1.1.1.1", "9.9.9.9"]): Promise<CheckLine[]> {
  const r = new Resolver({ timeout: 4000, tries: 2 });
  r.setServers(servers);
  return Promise.all(
    hosts.map(async (host): Promise<CheckLine> => {
      const [v4, v6] = await Promise.all([
        r.resolve4(host).catch(() => [] as string[]),
        r.resolve6(host).catch(() => [] as string[]),
      ]);
      const all = [...v4, ...v6];
      if (!all.length) return { host, ok: false, detail: "no A/AAAA record in public DNS" };
      const priv = all.filter(isPrivate);
      if (priv.length === all.length)
        return { host, ok: false, detail: `${all.join(", ")}: private address, not reachable from the internet` };
      return { host, ok: true, detail: all.join(", ") };
    }),
  );
}

export function isPrivate(ip: string): boolean {
  return (
    /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip) ||
    /^(fc|fd|fe80|::1$)/i.test(ip)
  );
}

/**
 * Port check: a helper answers a random token on host ports 80 and 443 (plain HTTP), then the controller fetches it via
 * each hostname. Success proves DNS → this host and the port forwarding. Routers without NAT loopback make this fail
 * from inside the LAN although outside works, so a failure is a warning, not a stop.
 */
export async function portCheck(docker: Docker, image: string, hosts: string[]): Promise<CheckLine[]> {
  const token = randomBytes(12).toString("hex");
  const name = "loge-portcheck";
  await docker.remove(name).catch(() => {});
  const res = await docker.call<{ Id: string }>("POST", `/containers/create?name=${name}`, {
    Image: image,
    Cmd: [
      "sh",
      "-c",
      `mkdir -p /www/.well-known && echo ${token} > /www/.well-known/loge-check && httpd -p 80 -h /www && httpd -f -p 443 -h /www`,
    ],
    // it answers for a few seconds; one still running after 5 min was left behind and blocks ports 80/443
    Labels: helperLabels(5 * 60_000),
    ExposedPorts: { "80/tcp": {}, "443/tcp": {} },
    HostConfig: { PortBindings: { "80/tcp": [{ HostPort: "80" }], "443/tcp": [{ HostPort: "443" }] } },
  });
  try {
    try {
      await docker.start(res.Id);
    } catch (e) {
      const msg = (e as Error).message;
      const busy = /address already in use|port is already allocated/i.test(msg);
      return hosts.map((host) => ({
        host,
        ok: false,
        detail: busy ? "port 80 or 443 is already used on this host" : msg,
      }));
    }
    await sleep(500);
    return await Promise.all(
      hosts.map(async (host): Promise<CheckLine> => {
        const out: string[] = [];
        let good = true;
        for (const port of [80, 443]) {
          try {
            const r = await http(`http://${host}:${port}/.well-known/loge-check`, { timeoutMs: 5000 });
            const hit = r.text.trim() === token;
            good &&= hit;
            out.push(`${port} ${hit ? "reaches this host" : `answers, but not from this host (${r.status})`}`);
          } catch (e) {
            good = false;
            const cause = (e as { cause?: { code?: string } }).cause?.code ?? (e as Error).message;
            out.push(`${port} not reachable (${cause})`);
          }
        }
        return { host, ok: good, detail: out.join("; ") };
      }),
    );
  } finally {
    await docker.remove(res.Id);
  }
}

/**
 * This host's address on its LAN, as a TV at home needs it: the source address of the host's default route, asked by a
 * helper on the host's network (the panel's own container only knows Docker's addresses). Null when there is none to
 * be sure of; on Docker Desktop this is the address of Docker's VM, not of the computer.
 */
export async function lanAddress(docker: Pick<Docker, "runOnce" | "hasImage">, image?: string): Promise<string | null> {
  try {
    const ref = image ?? (versions.images.helper as string);
    // a page waits for this answer: no download for it. The storage test and Install bring the helper image.
    if (!(await docker.hasImage(ref))) return null;
    const r = await docker.runOnce(
      ref,
      ["sh", "-c", "ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p' | head -n 1"],
      [],
      "host",
      undefined,
      8_000,
    );
    const ip = r.output.trim();
    if (r.code !== 0 || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) || ip.startsWith("127.")) return null;
    return ip;
  } catch {
    return null;
  }
}

/** Reverse proxies people run, by image. */
const PROXIES: [RegExp, string][] = [
  [/(^|\/)traefik$/, "Traefik"],
  [/nginx-proxy-manager|nginxproxymanager/, "Nginx Proxy Manager"],
  [/(^|\/)caddy$/, "Caddy"],
  [/(^|\/)swag$/, "SWAG"],
  [/(^|\/)nginx-proxy$/, "nginx-proxy"],
  [/(^|\/)haproxy$/, "HAProxy"],
];

export interface FrontDoor {
  /** ports 80 and 443 held by running containers that are not Loge's */
  taken: { port: number; container: string }[];
  /** a reverse proxy the user runs on this host, when one is found */
  proxy: { container: string; title: string } | null;
}

/**
 * What already stands at this host's front door: who holds ports 80 and 443 (Loge's Caddy needs them with an own
 * domain), and whether a reverse proxy runs here. Read-only, from Docker's container list; a program outside Docker
 * (a NAS's own web server) is not seen here, the DNS and port check finds it.
 */
export async function frontDoor(docker: Pick<Docker, "listContainers">): Promise<FrontDoor> {
  const out: FrontDoor = { taken: [], proxy: null };
  for (const c of await docker.listContainers()) {
    if (c.State !== "running" || c.Labels?.["loge.managed"] === "true" || c.Labels?.[HELPER_LABEL] === "true") continue;
    const container = (c.Names[0] ?? c.Id.slice(0, 12)).replace(/^\//, "");
    for (const port of [80, 443])
      if (c.Ports?.some((p) => p.PublicPort === port && p.Type === "tcp") && !out.taken.some((t) => t.port === port))
        out.taken.push({ port, container });
    const repo = (c.Image.toLowerCase().split("@")[0] ?? "").replace(/:[^/:]*$/, "");
    const title = PROXIES.find(([re]) => re.test(repo))?.[1];
    if (title && !out.proxy) out.proxy = { container, title };
  }
  out.taken.sort((a, b) => a.port - b.port);
  return out;
}
