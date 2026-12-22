// Torrents through the user's VPN (loge.yaml sources.vpn). The container "vpn" (gluetun) holds the tunnel
// and a firewall that lets nothing out next to it; qBittorrent lives in its network and has none of its own (`via` in
// src/catalog.ts). So a VPN that is down means no connection, not one from the user's own address. A second lock is in
// qBittorrent itself: it uses the tunnel's interface only, because gluetun up to 3.41.3 can let single packets of open
// connections out while the tunnel is being taken down.
// What counts is measured where the torrents are: the address the internet sees, asked from qBittorrent's container.
import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIPv4 } from "node:net";
import { need, type Service, vol } from "../catalog.ts";
import type { Config } from "../config.ts";
import { type Ctx, done, type Outcome, ok, type Secrets } from "../ctx.ts";
import { tar } from "../docker.ts";
import { http } from "../http.ts";
import { brokenContainer, lostNetwork } from "../reconcile.ts";
import { COUNTRIES, parseWireguard, type VpnProvider, vpnProvider } from "../vpnProviders.ts";

export const TUNNEL = "tun0";
/** The one path of gluetun's control server Loge uses, with a key of its own; everything else there is refused. */
const CONTROL = "http://127.0.0.1:8000/v1/vpn/status";
const CONTROL_KEY = "vpn.control";

/** Pages that answer with the caller's IPv4 address and nothing else. The smoke test sets its own. */
const addressPages = () =>
  process.env.LOGE_ADDRESS_URL
    ? [process.env.LOGE_ADDRESS_URL]
    : ["https://api.ipify.org", "https://ipv4.icanhazip.com"];

/** gluetun's list of servers, kept between containers. Nothing in it is worth a backup ("-cache", src/update.ts). */
const SERVERS = `${vol("vpn", "cache")}:/gluetun`;
/** Proton gives its list to signed-in accounts only; a file of the user's own names its server itself. */
const refreshable = (p: VpnProvider) => p.gluetun.provider !== "custom" && p.id !== "protonvpn";
/** A new list counts when it has this share of the old one's servers: a good part of the old ones is gone. */
const MIN_RATIO = "0.3";
/** Who may use gluetun's control server for what. */
const CONTROL_ROLES = "run/secrets/control.toml";

const nameOf = (c: Config) => {
  const p = vpnProvider(c.sources.vpn?.provider);
  return !p || p.id === "other" ? "the VPN" : p.name;
};

export function vpnService(c: Config, s: Secrets, carries: Service["carries"]): Service {
  const v = c.sources.vpn;
  const p = vpnProvider(v?.provider);
  if (!v || !p) throw new Error("no VPN in loge.yaml");
  const login = s.vpnLogin();
  const place =
    p.gluetun.provider === "custom" ? {} : placeOf(p.gluetun.place, p.names?.[v.country] ?? COUNTRIES[v.country]);
  return {
    id: "vpn",
    plugin: "downloads",
    carries,
    spec: {
      image: need("gluetun"),
      capAdd: ["NET_ADMIN"],
      devices: ["/dev/net/tun"],
      ...(refreshable(p) ? { mounts: [SERVERS] } : {}),
      env: {
        TZ: c.timezone,
        VPN_SERVICE_PROVIDER: p.gluetun.provider,
        VPN_TYPE: p.login === "file" ? "wireguard" : "openvpn",
        VPN_INTERFACE: TUNNEL,
        ...place,
        ...p.gluetun.env,
        // no lists from elsewhere at every start, and no question about new versions: Loge pins this one
        BLOCK_MALICIOUS: "off",
        VERSION_INFORMATION: "off",
        HTTP_CONTROL_SERVER_AUTH_CONFIG_FILEPATH: `/${CONTROL_ROLES}`,
        // a fresh list of servers every week, asked through the tunnel (the first one: refreshServers)
        ...(refreshable(p) ? { UPDATER_PERIOD: "168h", UPDATER_MIN_RATIO: MIN_RATIO } : {}),
        // The login itself is in files (preseedVpn), so `docker inspect` does not show it. This makes a new login a new
        // container; keyed, so it says nothing about the login.
        LOGE_LOGIN: login
          ? createHmac("sha256", s.get(CONTROL_KEY)).update(JSON.stringify(login)).digest("hex").slice(0, 16)
          : "missing",
      },
    },
  };
}

const placeOf = (key: string | undefined, name: string) => ({ [key ?? "SERVER_COUNTRIES"]: name });

/** The login and the control server's key, written into the new container before its first start. */
export async function preseedVpn(ctx: Ctx, id: string): Promise<void> {
  const provider = ctx.config.sources.vpn?.provider;
  const login = ctx.secrets.vpnLogin();
  if (!login) throw new Error(`the login for ${nameOf(ctx.config)} is missing. Enter it on Sources`);
  const files: Record<string, string> = {};
  if (login.file) files["run/secrets/wg0.conf"] = await wireguardConf(login.file, provider === "other");
  if (login.user) files["run/secrets/openvpn_user"] = login.user;
  if (login.password) files["run/secrets/openvpn_password"] = login.password;
  if (login.certificate) files["run/secrets/openvpn_clientcrt"] = login.certificate;
  if (login.key) files["run/secrets/openvpn_clientkey"] = login.key;
  files[CONTROL_ROLES] = [
    "[[roles]]",
    'name = "loge"',
    'routes = ["GET /v1/vpn/status", "PUT /v1/vpn/status"]',
    'auth = "apikey"',
    `apikey = "${ctx.secrets.get(CONTROL_KEY)}"`,
    "",
  ].join("\n");
  await ctx.docker.putArchive(
    id,
    "/",
    tar(Object.entries(files).map(([path, content]) => ({ path, content, mode: 0o600 }))),
  );
  await refreshServers(ctx);
}

/**
 * gluetun brings a list of every provider's servers, as old as its release: of some providers most of them are gone, and
 * every dead one costs a minute and more. So Loge has it fetch a new list before the first start. Without one (offline,
 * the provider's page is down) the list that came with it is used.
 */
async function refreshServers(ctx: Ctx): Promise<void> {
  const p = vpnProvider(ctx.config.sources.vpn?.provider);
  if (!p || !refreshable(p)) return;
  ctx.log(`vpn: fetching ${p.name}'s list of servers`);
  const cmd = ["update", "-enduser", "-minratio", MIN_RATIO, "-providers", p.gluetun.provider];
  const failed = await ctx.docker.runOnce(need("gluetun"), cmd, [SERVERS], undefined, undefined, 150_000).then(
    (r) => r.code !== 0,
    () => true,
  );
  if (failed) ctx.log(`vpn: no new list from ${p.name}, using the one that came with this version`);
}

/**
 * The parts of the user's file gluetun needs. With a provider it knows, gluetun picks the server itself (and another one
 * when that is down); otherwise it is the file's, as an address, because gluetun takes no name there.
 */
export async function wireguardConf(text: string, withServer: boolean): Promise<string> {
  const f = parseWireguard(text);
  const lines = ["[Interface]", `PrivateKey = ${f.privateKey}`, `Address = ${f.addresses.join(",")}`, "[Peer]"];
  if (f.presharedKey) lines.push(`PresharedKey = ${f.presharedKey}`);
  if (withServer && f.endpoint) {
    const { host, port } = f.endpoint;
    const address = isIPv4(host)
      ? host
      : await lookup(host, 4).then(
          (r) => r.address,
          () => {
            throw new Error(`the VPN server ${host} from the WireGuard file cannot be found`);
          },
        );
    lines.push(`PublicKey = ${f.publicKey}`, `Endpoint = ${address}:${port}`);
  }
  return `${lines.join("\n")}\n`;
}

const container = (ctx: Ctx, id: string): string => {
  const c = ctx.container(id);
  if (!c) throw new Error(`the container of ${id} is missing`);
  return c;
};

/** The address the internet sees when qBittorrent's container asks; undefined without a connection. */
async function outside(ctx: Ctx, pages = addressPages()): Promise<string | undefined> {
  for (const url of pages) {
    const r = await ctx.docker.exec(container(ctx, "qbittorrent"), ["curl", "-4", "-s", "-S", "-f", "-m", "8", url]);
    const text = r.output.trim();
    if (r.code === 0 && isIPv4(text)) return text;
  }
  return undefined;
}

/** The user's own address, asked from here; undefined when no page answers. */
async function home(): Promise<string | undefined> {
  for (const url of addressPages()) {
    const text = await http(url, { timeoutMs: 8000 }).then(
      (r) => (r.status === 200 ? r.text.trim() : ""),
      () => "",
    );
    if (isIPv4(text)) return text;
  }
  return undefined;
}

/** Why the tunnel is not up, from the last lines of gluetun's log. */
export function vpnProblem(log: string, name: string): string {
  if (/AUTH_FAILED|credentials might be wrong/i.test(log))
    return `${name} does not accept the login. Copy it again on Sources, and check that the subscription or trial has not ended`;
  if (/no server found|no valid server|filter.*not valid|is not valid: .*country/i.test(log))
    return `${name} has no fitting server in this country. Pick another one on Sources`;
  if (/\/dev\/net\/tun|TUN device/i.test(log))
    return "this host does not give containers a tunnel device (/dev/net/tun). Load the kernel module “tun” on it";
  return `${name} does not answer. Its login or file is wrong or too old, the subscription has ended, or it has trouble`;
}

async function why(ctx: Ctx): Promise<string> {
  const log = await ctx.docker.logs(container(ctx, "vpn"), 80).catch(() => "");
  return vpnProblem(log, nameOf(ctx.config));
}

const WAIT = "Nothing is downloaded until it is up";

/** Wiring step: the tunnel is up, and what qBittorrent's container sends comes from the VPN's address. */
export async function throughVpn(ctx: Ctx, waitMs = 90_000, everyMs = 3000): Promise<Outcome> {
  const until = Date.now() + waitMs;
  let seen = await outside(ctx);
  // a final test that was cut off (a restart of Loge) left it down
  if (!seen && (await control(ctx).catch(() => "")) === "stopped") await control(ctx, "running");
  while (!seen && Date.now() < until) {
    const c = await ctx.docker.inspect(container(ctx, "vpn"));
    if (c && brokenContainer(c, 0)) break;
    await new Promise((r) => setTimeout(r, everyMs));
    seen = await outside(ctx);
  }
  if (!seen) throw new Error(`${await why(ctx)}. ${WAIT}`);
  await notHome(ctx, seen);
  return ok(`through ${nameOf(ctx.config)}, not from your own address`);
}

/** The one thing that must never be: torrents from the user's own address. qBittorrent stops then. */
async function notHome(ctx: Ctx, seen: string): Promise<void> {
  const own = await home();
  if (own === undefined)
    throw new Error(
      "your own address could not be looked up, so Loge cannot tell whether downloads hide it. Try again",
    );
  if (own !== seen) return;
  await stopForLeak(ctx);
  throw new Error("downloads would have come from your own address although the VPN is on. qBittorrent is stopped");
}

/** The VPN container that let something out: the job does not start qBittorrent behind that one again. */
const LEAK = "vpn.leak";
async function stopForLeak(ctx: Ctx): Promise<void> {
  ctx.store.set(LEAK, container(ctx, "vpn"));
  await ctx.docker.stop(container(ctx, "qbittorrent"));
}

async function control(ctx: Ctx, status?: "running" | "stopped"): Promise<string> {
  const key = `X-API-Key: ${ctx.secrets.get(CONTROL_KEY)}`;
  const send = status
    ? ["--method=PUT", "--header=Content-Type: application/json", `--body-data={"status":"${status}"}`]
    : [];
  const r = await ctx.docker.exec(container(ctx, "vpn"), [
    "wget",
    "-q",
    "-T",
    "20",
    "-O",
    "-",
    `--header=${key}`,
    ...send,
    CONTROL,
  ]);
  if (r.code !== 0) throw new Error("the VPN's container does not take commands");
  return /"(?:status|outcome)"\s*:\s*"([^"]+)"/.exec(r.output)?.[1] ?? "";
}

/**
 * For the final test: takes the tunnel down for a few seconds and tries to get out of qBittorrent's container, by name and
 * by address. Nothing may answer.
 */
export async function vpnProbe(
  ctx: Ctx,
  log: (m: string) => void,
  waitMs = 90_000,
): Promise<{ ok: boolean; detail: string }> {
  await throughVpn(ctx, waitMs);
  log("vpn: taking it down for a moment to see that nothing gets out");
  let leak = false;
  let sure = false;
  try {
    await control(ctx, "stopped");
    leak = !!(await outside(ctx));
    const direct = await ctx.docker.exec(container(ctx, "qbittorrent"), [
      "curl",
      "-s",
      "-m",
      "5",
      "-o",
      "/dev/null",
      "https://1.1.1.1",
    ]);
    leak ||= direct.code === 0;
    // still down: otherwise what got out may have gone through the tunnel
    sure = (await control(ctx)) === "stopped";
  } finally {
    await control(ctx, "running");
  }
  await throughVpn(ctx, waitMs);
  if (!sure) return { ok: false, detail: "the VPN came back during the test, so it says nothing. Run it again" };
  if (!leak) {
    if (ctx.store.get(LEAK) !== undefined) ctx.store.set(LEAK, undefined);
    return { ok: true, detail: `through ${nameOf(ctx.config)}; with the VPN down, nothing gets out` };
  }
  await stopForLeak(ctx);
  return { ok: false, detail: "with the VPN down, downloads still had a connection. qBittorrent is stopped" };
}

/**
 * Job: qBittorrent is in the VPN's network (after a restart of the VPN or the host it hangs in a dead one), and the VPN is
 * up. An ended trial or subscription shows here.
 */
export async function vpnJob(ctx: Ctx): Promise<Outcome> {
  const [qb, vpn] = [container(ctx, "qbittorrent"), container(ctx, "vpn")];
  const [q, v] = await Promise.all([ctx.docker.inspect(qb), ctx.docker.inspect(vpn)]);
  if (q?.HostConfig?.NetworkMode !== `container:${v?.Id}`) {
    if (q?.State.Running) await ctx.docker.stop(qb);
    throw new Error("qBittorrent is not connected to the VPN's container, so it is stopped. Run Apply");
  }
  if (!q.State.Running && ctx.store.get(LEAK) === vpn)
    throw new Error("downloads had a connection next to the VPN, so qBittorrent is stopped. Run the final test again");
  let restarted = false;
  if (!v?.State.Running) {
    await ctx.docker.start(vpn);
    restarted = true;
  }
  if (restarted || !q.State.Running || (await lostNetwork(ctx, qb, vpn))) {
    await ctx.docker.restart(qb);
    restarted = true;
  }
  const up = await throughVpn(ctx, restarted ? 90_000 : 20_000);
  return restarted ? done(`qBittorrent connected to the VPN again; ${up.detail}`) : up;
}
