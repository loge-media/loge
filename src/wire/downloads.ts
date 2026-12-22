// Download clients: rdt-client (debrid, speaks the qBittorrent API) or qBittorrent itself.
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { storageLayout, usesVpn } from "../config.ts";
import { type Ctx, done, type Outcome, ok } from "../ctx.ts";
import { tar } from "../docker.ts";
import { http, json } from "../http.ts";
import { TUNNEL } from "./vpn.ts";

interface RdtSetting {
  key: string;
  value: unknown;
  enumValues: Record<string, string> | null;
}

const cookieOf = (res: { headers: Headers }) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

/**
 * Sign in to rdt-client with the services' login. An install from 0.2.1 or older has the old shared password there:
 * Loge gets in with it once and changes it (rdt-client's own "update login" call).
 */
async function rdtLogin(ctx: Ctx): Promise<{ cookie: string; created: boolean; moved: boolean }> {
  const R = ctx.url("rdtclient");
  const creds = { userName: ctx.config.admin.user, password: ctx.secrets.servicePassword() };
  const state = await http(`${R}/Api/Authentication/IsLoggedIn`);
  if (state.status === 402) {
    // "Setup required": the first account is created without a login.
    const res = await http(`${R}/Api/Authentication/Create`, { body: creds });
    if (res.status !== 200) throw new Error(`rdt-client login: ${res.status} ${res.text.slice(0, 200)}`);
    return { cookie: cookieOf(res), created: true, moved: false };
  }
  const login = (password: string) =>
    http(`${R}/Api/Authentication/Login`, { body: { userName: creds.userName, password } });
  let res = await login(creds.password);
  if (res.status === 200) return { cookie: cookieOf(res), created: false, moved: false };
  const legacy = ctx.secrets.legacyPassword();
  const old = legacy === undefined ? undefined : await login(legacy);
  if (old?.status !== 200)
    throw new Error(
      `rdt-client does not accept the login for apps (${creds.userName}): ${res.status} ${res.text.slice(0, 200)}. Was its password changed there? Set it to the one the panel shows (Services)`,
    );
  const upd = await http(`${R}/Api/Authentication/Update`, { headers: { Cookie: cookieOf(old) }, body: creds });
  if (upd.status !== 200) throw new Error(`rdt-client did not take the new password: ${upd.status}`);
  res = await login(creds.password);
  if (res.status !== 200) throw new Error(`rdt-client login with the new password: ${res.status}`);
  return { cookie: cookieOf(res), created: false, moved: true };
}

export async function rdtclient(ctx: Ctx): Promise<Outcome> {
  const R = ctx.url("rdtclient");
  const { cookie, created, moved } = await rdtLogin(ctx);
  const h = { Cookie: cookie };
  const settings = await json<RdtSetting[]>(`${R}/Api/Settings`, { headers: h });
  const get = (k: string) => settings.find((s) => s.key === k);
  const st = storageLayout(ctx.config);
  const want: Record<string, unknown> = {
    "DownloadClient:DownloadPath": st.downloads,
    "DownloadClient:MappedPath": st.downloads,
    // More parallel downloads made the debrid CDN answer 429 mid-file.
    "DownloadClient:ParallelCount": 3,
    // An uncached torrent the provider cannot finish turns into an error after 6 h, so the *arr app grabs another release.
    "Integrations:Default:TorrentLifetime": 360,
  };
  const debrid = ctx.config.sources.debrid;
  const key = ctx.secrets.debridKey();
  if (debrid && key) {
    const e = get("Provider:Provider")?.enumValues ?? {};
    const idx = Object.entries(e).find(([, name]) => name.toLowerCase() === debrid.provider.toLowerCase())?.[0];
    if (idx === undefined)
      throw new Error(`rdt-client does not support "${debrid.provider}" (${Object.values(e).join(", ")})`);
    want["Provider:Provider"] = Number(idx);
    want["Provider:ApiKey"] = key;
  }
  const diff = Object.entries(want).filter(([k, v]) => get(k)?.value !== v);
  if (diff.length) {
    await json(`${R}/Api/Settings`, { method: "PUT", headers: h, body: diff.map(([k, v]) => ({ key: k, value: v })) });
  }
  const note = debrid && !key ? ` (no debrid key in ${debrid.keyFile})` : "";
  if (!created && !moved && !diff.length) return ok(`settings in place${note}`);
  return done(
    `${created ? "admin created, " : moved ? "new password (the login for apps), " : ""}${diff.map(([k]) => k.split(":").pop()).join(", ") || "no other changes"}${note}`,
  );
}

/** qBittorrent's WebUI password hash: PBKDF2-SHA512, 100 000 rounds, 16-byte salt. */
export function qbitHash(password: string): string {
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(password, salt, 100_000, 64, "sha512");
  return `@ByteArray(${salt.toString("base64")}:${hash.toString("base64")})`;
}

/**
 * An INI file with these values set; everything else in it stays, `undefined` takes a key out. "?" before a key: only when
 * the file has none yet.
 */
export function setIni(text: string, want: Record<string, Record<string, string | undefined>>): string {
  const sections: { name: string; lines: string[] }[] = [{ name: "", lines: [] }];
  for (const line of text.split(/\r?\n/)) {
    const name = /^\[(.+)\]$/.exec(line.trim())?.[1];
    if (name !== undefined) sections.push({ name, lines: [] });
    else if (line.trim()) sections.at(-1)?.lines.push(line);
  }
  for (const [name, values] of Object.entries(want)) {
    let s = sections.find((x) => x.name === name);
    if (!s) {
      s = { name, lines: [] };
      sections.push(s);
    }
    for (const [k, value] of Object.entries(values)) {
      const key = k.replace(/^\?/, "");
      const has = (l: string) => l.slice(0, l.indexOf("=")).trim() === key;
      if (k.startsWith("?") && s.lines.some(has)) continue;
      s.lines = s.lines.filter((l) => !has(l));
      if (value !== undefined) s.lines.push(`${key}=${value}`);
    }
  }
  return `${sections
    .filter((s) => s.name || s.lines.length)
    .map((s) => [...(s.name ? [`[${s.name}]`] : []), ...s.lines].join("\n"))
    .join("\n\n")}\n`;
}

/**
 * Written into the qBittorrent config volume before a container's first start: admin login, paths, no seeding beyond ratio
 * 1, the VPN's interface. A new container gets the volume of the one before (a new image, a new VPN): what the user set
 * there stays.
 */
export async function preseedQbit(ctx: Ctx, id: string): Promise<void> {
  const st = storageLayout(ctx.config);
  const path = "qBittorrent/qBittorrent.conf";
  const old = (await ctx.docker.readFile(id, `/config/${path}`))?.toString() ?? "";
  // without a VPN, an interface the user chose there is theirs
  const tunnel = usesVpn(ctx.config) ? TUNNEL : undefined;
  const network =
    tunnel || old.includes(`Session\\Interface=${TUNNEL}`)
      ? { "Session\\Interface": tunnel, "Session\\InterfaceName": tunnel }
      : {};
  const content = setIni(old, {
    BitTorrent: {
      "Session\\DefaultSavePath": st.downloads,
      "Session\\TempPath": `${st.downloads}/incomplete`,
      "?Session\\GlobalMaxRatio": "1",
      ...network,
    },
    Preferences: {
      "WebUI\\Port": "8081",
      "WebUI\\Username": ctx.config.admin.user,
      "WebUI\\Password_PBKDF2": `"${qbitHash(ctx.secrets.servicePassword())}"`,
      "WebUI\\HostHeaderValidation": "false",
      "WebUI\\CSRFProtection": "false",
    },
  });
  const { uid, gid } = ctx.config.storage;
  await ctx.docker.putArchive(id, "/config", tar([{ path, content, uid, gid }]));
}

export async function qbittorrent(ctx: Ctx): Promise<Outcome> {
  const Q = ctx.url("qbittorrent");
  const form = { "Content-Type": "application/x-www-form-urlencoded", Referer: Q };
  const login = (password: string) =>
    http(`${Q}/api/v2/auth/login`, {
      raw: new URLSearchParams({ username: ctx.config.admin.user, password }).toString(),
      headers: form,
    });
  // qBittorrent 5 answers 204 on success, older versions 200 "Ok."
  const good = (r: { status: number; text: string }) =>
    r.status === 204 || (r.status === 200 && r.text.startsWith("Ok"));
  const pw = ctx.secrets.servicePassword();
  const res = await login(pw);
  if (good(res)) return ok("login works");
  // an install from 0.2.1 or older whose container was not made anew: in with the old password once, then change it
  const legacy = ctx.secrets.legacyPassword();
  const old = legacy === undefined ? undefined : await login(legacy);
  if (!old || !good(old)) throw new Error(`qBittorrent login failed: ${res.status} ${res.text}`);
  const set = await http(`${Q}/api/v2/app/setPreferences`, {
    raw: new URLSearchParams({ json: JSON.stringify({ web_ui_password: pw }) }).toString(),
    headers: { ...form, Cookie: cookieOf(old) },
  });
  if (set.status !== 200 || !good(await login(pw)))
    throw new Error(`qBittorrent did not take the new password (${set.status})`);
  return done("new password (the login for apps)");
}

/** Behind a VPN qBittorrent may use the tunnel's interface only; without one, any again (src/wire/vpn.ts). */
export async function qbittorrentNetwork(ctx: Ctx): Promise<Outcome> {
  const Q = ctx.url("qbittorrent");
  const headers = { "Content-Type": "application/x-www-form-urlencoded", Referer: Q };
  const login = await http(`${Q}/api/v2/auth/login`, {
    raw: new URLSearchParams({ username: ctx.config.admin.user, password: ctx.secrets.servicePassword() }).toString(),
    headers,
  });
  const h = { ...headers, Cookie: cookieOf(login) };
  const read = async () =>
    (await json<{ current_network_interface?: string }>(`${Q}/api/v2/app/preferences`, { headers: h }))
      .current_network_interface ?? "";
  const now = await read();
  const vpn = usesVpn(ctx.config);
  // without a VPN, an interface the user chose there is theirs
  if (vpn ? now === TUNNEL : now !== TUNNEL) return ok(vpn ? "the VPN's only" : "in place");
  const want = vpn ? TUNNEL : "";
  const set = await http(`${Q}/api/v2/app/setPreferences`, {
    raw: new URLSearchParams({
      json: JSON.stringify({ current_network_interface: want, current_interface_name: want }),
    }).toString(),
    headers: h,
  });
  if (set.status !== 200 || (await read()) !== want)
    throw new Error(`qBittorrent did not take the network setting (${set.status})`);
  return done(vpn ? "the VPN's only" : "your own connection again");
}
