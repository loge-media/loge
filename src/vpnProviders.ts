// The VPN providers Loge can download torrents through, what each needs, and the countries Loge offers (their names
// differ per provider; checked against the server list of the pinned gluetun, versions.json). No server imports: the
// panel's web build reads this file, too. Links are the providers' own pages, without referral codes.

/**
 * What the user copies from the provider: a user name and password made for manual setup, the same with a certificate and
 * its key (CyberGhost), or a WireGuard file.
 */
export type VpnLoginKind = "password" | "certificate" | "file";

export interface VpnProvider {
  id: string;
  name: string;
  login: VpnLoginKind;
  /** the page with the login or file, behind the provider's own sign-in */
  loginUrl?: string;
  signUpUrl?: string;
  /** where on that page, in words */
  where: string;
  /** free plans and trials: only what the provider's own pages say (2026-12-22) */
  trial?: string;
  /** gluetun's settings: its name for the provider, and what else it needs */
  gluetun: { provider: string; place?: "SERVER_COUNTRIES" | "SERVER_REGIONS"; env?: Record<string, string> };
  /** names that differ from COUNTRIES */
  names?: Partial<Record<Country, string>>;
}

/** Countries with servers for torrents at every provider below. */
export const COUNTRIES = {
  NL: "Netherlands",
  CH: "Switzerland",
  DE: "Germany",
  AT: "Austria",
  SE: "Sweden",
  NO: "Norway",
  DK: "Denmark",
  BE: "Belgium",
  FR: "France",
  ES: "Spain",
  IT: "Italy",
  PL: "Poland",
  CZ: "Czech Republic",
  GB: "United Kingdom",
  CA: "Canada",
  US: "United States",
  AU: "Australia",
} as const;
export type Country = keyof typeof COUNTRIES;
export const COUNTRY_IDS = Object.keys(COUNTRIES) as [Country, ...Country[]];

export const VPN_PROVIDERS: VpnProvider[] = [
  {
    id: "nordvpn",
    name: "NordVPN",
    login: "password",
    loginUrl: "https://my.nordaccount.com/dashboard/nordvpn/manual-configuration/service-credentials/",
    signUpUrl: "https://nordvpn.com/",
    where: "“Set up NordVPN manually”, then “Service credentials”. Not your e-mail address and password.",
    trial: "A 7-day trial in some countries, and 30 days to get your money back.",
    // Without this, one server in five is a "Dedicated IP" one, which refuses a normal subscription.
    gluetun: { provider: "nordvpn", env: { SERVER_CATEGORIES: "Standard VPN servers" } },
  },
  {
    id: "expressvpn",
    name: "ExpressVPN",
    login: "password",
    loginUrl: "https://portal.expressvpn.com/setup",
    signUpUrl: "https://www.expressvpn.com/",
    where: "“Manual configuration”, for OpenVPN. Not your e-mail address and password.",
    gluetun: { provider: "expressvpn" },
    names: { GB: "UK", US: "USA" },
  },
  {
    id: "surfshark",
    name: "Surfshark",
    login: "password",
    loginUrl: "https://my.surfshark.com/vpn/manual-setup/main",
    signUpUrl: "https://surfshark.com/",
    where: "“Manual setup”, “OpenVPN”, then “Credentials”. Not your e-mail address and password.",
    trial: "A 7-day trial with the longer plans, and 30 days to get your money back.",
    gluetun: { provider: "surfshark" },
  },
  {
    id: "protonvpn",
    name: "Proton VPN",
    login: "file",
    loginUrl: "https://account.proton.me/u/0/vpn/WireGuard",
    signUpUrl: "https://protonvpn.com/pricing",
    where: "“WireGuard configuration”: pick “Router” or “Linux”, then “Create” and download the file.",
    trial: "The free plan does not allow torrents. Paid plans: 30 days to get your money back.",
    gluetun: { provider: "protonvpn", env: { PORT_FORWARD_ONLY: "on" } },
  },
  {
    id: "pia",
    name: "Private Internet Access",
    login: "password",
    loginUrl: "https://www.privateinternetaccess.com/account/client-control-panel",
    signUpUrl: "https://www.privateinternetaccess.com/",
    where: "the user name (it starts with “p”) and password.",
    trial: "30 days to get your money back.",
    gluetun: { provider: "private internet access", place: "SERVER_REGIONS" },
    names: {
      DE: "DE Berlin,DE Frankfurt",
      SE: "SE Stockholm",
      ES: "ES Madrid,ES Valencia",
      IT: "IT Milano",
      GB: "UK London,UK Manchester",
      CA: "CA Toronto,CA Montreal",
      US: "US East",
      AU: "AU Sydney",
    },
  },
  {
    id: "cyberghost",
    name: "CyberGhost",
    login: "certificate",
    loginUrl: "https://my.cyberghostvpn.com/",
    signUpUrl: "https://www.cyberghostvpn.com/",
    where: "“Configure device” for OpenVPN. It shows a user name and password and has a ZIP with the two files.",
    trial: "Its trial works in CyberGhost's own app only, not here. Paid plans: 14 to 45 days to get your money back.",
    gluetun: { provider: "cyberghost" },
  },
  {
    id: "mullvad",
    name: "Mullvad",
    login: "file",
    loginUrl: "https://mullvad.net/en/account/wireguard-config",
    signUpUrl: "https://mullvad.net/",
    where: "“WireGuard configuration”: generate a key, pick any server and download the file.",
    trial: "No trial, but 14 days to get your money back (not for cash or crypto).",
    gluetun: { provider: "mullvad" },
    names: { GB: "UK", US: "USA" },
  },
  {
    id: "ipvanish",
    name: "IPVanish",
    login: "password",
    loginUrl: "https://my.ipvanish.com/",
    signUpUrl: "https://www.ipvanish.com/",
    where: "the user name and password for OpenVPN.",
    gluetun: { provider: "ipvanish" },
  },
  {
    id: "purevpn",
    name: "PureVPN",
    login: "password",
    loginUrl: "https://my.purevpn.com/",
    signUpUrl: "https://www.purevpn.com/",
    where: "“Subscription”, then “VPN credentials”. Not your e-mail address and password.",
    gluetun: { provider: "purevpn" },
  },
  {
    id: "windscribe",
    name: "Windscribe",
    login: "file",
    loginUrl: "https://windscribe.com/myaccount/config-generator",
    signUpUrl: "https://windscribe.com/",
    where: "“Config generator”, “WireGuard”: pick any place and download the file.",
    trial: "The free plan cannot create this file.",
    gluetun: { provider: "windscribe", place: "SERVER_REGIONS" },
    names: { CA: "Canada East", US: "US East" },
  },
  {
    id: "other",
    name: "Another provider (WireGuard file)",
    login: "file",
    where: "a WireGuard configuration file (.conf). The provider must allow torrents.",
    gluetun: { provider: "custom" },
  },
];

export const vpnProvider = (id: string | undefined) => VPN_PROVIDERS.find((p) => p.id === id);

/** What the panel sends and Loge keeps (secrets/vpn.json): the login of one provider. */
export interface VpnLoginIn {
  user?: string;
  password?: string;
  /** the text of a WireGuard file */
  file?: string;
  /** PEM texts */
  certificate?: string;
  key?: string;
}

export interface WireguardFile {
  privateKey: string;
  /** IPv4 only: the loge network has no IPv6 */
  addresses: string[];
  presharedKey?: string;
  publicKey?: string;
  /** host or address, and port */
  endpoint?: { host: string; port: number };
}

const KEY = /^[A-Za-z0-9+/]{43}=$/;

/** Reads a WireGuard configuration file; throws a sentence for the user. */
export function parseWireguard(text: string): WireguardFile {
  const at: Record<string, string> = {};
  let section = "";
  let peers = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[#;].*$/, "").trim();
    if (!line) continue;
    const head = /^\[(\w+)\]$/.exec(line)?.[1];
    if (head) {
      section = head.toLowerCase();
      if (section === "peer") peers++;
      continue;
    }
    const m = /^(\w+)\s*=\s*(.*)$/.exec(line);
    const name = `${section}.${m?.[1]?.toLowerCase()}`;
    // the first server of a file that lists several; an interface may name its addresses on several lines
    if (!m || (section === "peer" && peers > 1)) continue;
    at[name] = name === "interface.address" && at[name] ? `${at[name]},${m[2]}` : (m[2] ?? "").trim();
  }
  const privateKey = at["interface.privatekey"];
  if (!privateKey) throw new Error("This is not a WireGuard file: it has no PrivateKey line. Download it again");
  const keys = { PrivateKey: privateKey, PresharedKey: at["peer.presharedkey"], PublicKey: at["peer.publickey"] };
  for (const [name, v] of Object.entries(keys))
    if (v && !KEY.test(v)) throw new Error(`The ${name} in this WireGuard file is not complete. Download it again`);
  const addresses = (at["interface.address"] ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter((a) => /^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(a))
    .map((a) => (a.includes("/") ? a : `${a}/32`));
  if (!addresses.length) throw new Error("This WireGuard file has no IPv4 address (the Address line)");
  const e = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(at["peer.endpoint"] ?? "");
  return {
    privateKey,
    addresses,
    ...(keys.PresharedKey ? { presharedKey: keys.PresharedKey } : {}),
    ...(keys.PublicKey ? { publicKey: keys.PublicKey } : {}),
    ...(e?.[1] ? { endpoint: { host: e[1], port: Number(e[2]) } } : {}),
  };
}

const PEM = /-----BEGIN [A-Z ]+-----[A-Za-z0-9+/=\s]+-----END [A-Z ]+-----/;

/** Why this login cannot be used for the provider, or undefined. */
export function vpnLoginProblem(id: string, l: VpnLoginIn): string | undefined {
  const p = vpnProvider(id);
  if (!p) return `Loge does not know the VPN provider "${id}"`;
  if (p.login === "file") {
    if (!l.file?.trim()) return `Add the WireGuard file from ${p.id === "other" ? "your provider" : p.name}`;
    try {
      const f = parseWireguard(l.file);
      if (id === "other" && (!f.endpoint || !f.publicKey))
        return "This WireGuard file names no server (the Endpoint and PublicKey lines)";
      if (id === "other" && f.endpoint?.host.startsWith("["))
        return "This WireGuard file's server has an IPv6 address; Loge needs one with an IPv4 address or a name";
      // gluetun insists on it for this one
      if (id === "windscribe" && !f.presharedKey)
        return "This WireGuard file has no PresharedKey line. Download it again";
    } catch (e) {
      return (e as Error).message;
    }
    return undefined;
  }
  if (!l.user?.trim() || !l.password?.trim()) return `Enter the user name and password from ${p.name}`;
  if (/[\r\n]/.test(`${l.user.trim()}${l.password.trim()}`)) return "The user name and password are one line each";
  if (p.login !== "certificate") return undefined;
  if (!PEM.test(l.certificate ?? "")) return "Add the file client.crt from the ZIP";
  if (!PEM.test(l.key ?? "") || !/PRIVATE KEY/.test(l.key ?? "")) return "Add the file client.key from the ZIP";
  return undefined;
}

/** The country Loge starts with: the user's own when every provider has it, else the Netherlands. */
export const defaultCountry = (code: string | undefined): Country =>
  code && code in COUNTRIES ? (code as Country) : "NL";
