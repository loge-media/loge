// Access: LAN only, own domain through Loge's Caddy (after DNS and port checks), an existing reverse proxy, or the host's
// Tailscale (offered only when Loge finds one).
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { appLink, HOME_IPV4 } from "../../../../src/player/app-link.ts";
import { api, type ConfigPatch, call, errText, frontQuery, targetsQuery } from "../../lib/api.ts";
import { HOST_PLACEHOLDER, isLocal, shownHost } from "../../lib/host.ts";
import { kindOf, PROXY_KINDS, type ProxyKind, proxyExample } from "../../lib/proxy.ts";
import { CopyText } from "../../ui/copy.tsx";
import { Checks, Choice, Field, Notice, Pairs, Spinner, Text } from "../../ui/form.tsx";
import { PageHead, Saved, usePage } from "../../ui/page.tsx";
import { QrCode } from "../../ui/qr.tsx";
import { Term } from "../../ui/term.tsx";

export const Route = createFileRoute("/_app/access")({ component: AccessPage });

type Access = NonNullable<ConfigPatch["access"]>;
type Hosts = { jellyfin: string; seerr: string; panel: string; audiobooks?: string; player?: string };
type Mode = "lan" | "domain" | "proxy" | "tailscale";
// the player's port is optional (docs/player.md D5): unset, it is 7443, and Jellyfin keeps 443
type TsPorts = { jellyfin: number; seerr: number; panel: number; audiobooks: number; player?: number };
const PLAYER_TS_PORT = 7443;
const TS_PORTS: TsPorts = { jellyfin: 443, seerr: 8443, panel: 9443, audiobooks: 10443 };
const STAGING = "https://acme-staging-v02.api.letsencrypt.org/directory";

/** What goes with each example. */
const HINTS: Record<ProxyKind, ReactNode> = {
  nginx: (
    <>
      A file for <code>/etc/nginx/conf.d/</code>. Keep the <code>Host</code> line: without it nginx passes visitors from
      the internet off as visitors at home. In Nginx Proxy Manager you need no file: add a proxy host for each address
      above, with scheme http, "Websockets Support" on and a certificate.
    </>
  ),
  traefik: (
    <>
      A file for Traefik's file provider. Labels do not work here, because Loge creates the containers itself. Traefik
      breaks off an upload that takes longer than a minute; for audiobooks set{" "}
      <code>entryPoints.websecure.transport.respondingTimeouts.readTimeout: 0</code> in its main configuration.
    </>
  ),
  caddy: <>Add this to your Caddyfile. Caddy gets the certificates by itself.</>,
};

function AccessPage() {
  const page = usePage("/access");
  const init = page.cfg.config.access;
  // the first run starts at home: nothing reachable from outside until the user picks a way
  const [mode, setMode] = useState<Mode>(page.wizard && !page.chose("access") ? "lan" : (init?.mode ?? "lan"));
  const [tsPorts, setTsPorts] = useState<TsPorts>(init?.tailscale?.ports ?? TS_PORTS);
  const [tsAllowed, setTsAllowed] = useState(init?.mode === "tailscale");
  // What Loge would change in Tailscale Serve, checked with the ports as they were when "Check again" was pressed.
  const ts = useQuery({
    queryKey: ["tailscale"],
    queryFn: () =>
      call(api.access.tailscale.$post({ json: { tailscale: { socket: init?.tailscale?.socket, ports: tsPorts } } })),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  const tsFound = !!ts.data?.found || init?.mode === "tailscale";
  const [domain, setDomain] = useState(init?.domain ?? "");
  const [email, setEmail] = useState(init?.email ?? "");
  const [hosts, setHosts] = useState<Hosts>(init?.hosts ?? { jellyfin: "watch", seerr: "requests", panel: "loge" });
  const initCa = init?.acme?.ca;
  const [caKind, setCaKind] = useState<"le" | "staging" | "custom">(
    !initCa ? "le" : initCa === STAGING ? "staging" : "custom",
  );
  const [caUrl, setCaUrl] = useState(initCa && initCa !== STAGING ? initCa : "");
  const [root, setRoot] = useState("");
  const [err, setErr] = useState("");
  // the example shown: the user's pick, else the proxy Loge found on this host
  const [kind, setKind] = useState<ProxyKind>();
  // LAN addresses that count as away from home for Jellyfin (a tailnet subnet router, a VPN gateway)
  const [remote, setRemote] = useState((init?.remote ?? []).join(", "));
  // open when there is something in it; after that the user decides (it must not close while they type)
  const [advanced, setAdvanced] = useState((init?.remote ?? []).length > 0);
  const remoteList = addresses(remote);
  const player = page.cfg.config.plugins?.includes("player") ?? false;
  // the user's own proxy, as the player sees it
  const was = page.cfg.config.player;
  const [trusted, setTrusted] = useState((was?.trustedProxies ?? []).join(", "));
  const [always, setAlways] = useState(was?.cookies === "always");
  // What stands at this host's front door already, and the host's address on the LAN: on the server itself the
  // browser's "127.0.0.1" is no address a TV could use.
  const front = useQuery(frontQuery);
  // the apps find this server by themselves in the home network; how that goes on this host
  const [findable, setFindable] = useState(init?.discovery ?? true);
  const search = useQuery({
    queryKey: ["discovery"],
    queryFn: () => call(api.access.discovery.$get()),
    enabled: player,
    refetchInterval: (q) => (q.state.data?.state === "starting" ? 2_000 : 15_000),
  });
  // the code for the apps: the addresses the last Apply set up
  const app = useQuery({ queryKey: ["app"], queryFn: () => call(api.access.app.$get()), enabled: player });
  const local = isLocal(location.hostname);
  const host = shownHost(location.hostname, front.data?.lan) ?? HOST_PLACEHOLDER;
  const taken = front.data?.taken ?? [];
  const proxy = front.data?.proxy ?? null;

  // Kept in every mode once used: the next Apply then takes Loge's entries out of Tailscale Serve again.
  const tailscale =
    mode === "tailscale" || init?.tailscale
      ? { socket: ts.data?.socket ?? init?.tailscale?.socket, ports: tsPorts }
      : undefined;
  const access = (): Access => {
    if (mode !== "domain")
      return { mode, remote: remoteList, discovery: findable, hosts, ...(tailscale ? { tailscale } : {}) };
    const ca = caKind === "le" ? undefined : caKind === "staging" ? STAGING : caUrl;
    return {
      mode,
      remote: remoteList,
      discovery: findable,
      domain: domain.trim().toLowerCase(),
      ...(email ? { email: email.trim() } : {}),
      hosts,
      ...(ca ? { acme: { ca } } : {}),
      ...(tailscale ? { tailscale } : {}),
    };
  };
  const secrets = caKind === "custom" ? (root ? { acmeRoot: root } : undefined) : { acmeRoot: "" };
  const check = useMutation({
    mutationFn: () => call(api.access.check.$post({ json: { access: access(), secrets } })),
  });

  const save = async () => {
    setErr("");
    const res = check.data;
    const bad = res && [...res.dns, ...res.ports].some((l) => !l.ok);
    if (mode === "tailscale" && !tsAllowed) {
      setErr("Tick the box to let Loge add its entries to Tailscale Serve, or pick another way.");
      return;
    }
    if (mode === "domain" && (!res || bad)) {
      const why = !res ? "The DNS and port check has not run." : "The DNS or port check failed.";
      if (!confirm(`${why} Caddy may not get certificates. Save anyway?`)) return;
    }
    // whole sections are saved: the player's other settings go along as they are
    const list = addresses(trusted);
    const changed = list.join() !== (was?.trustedProxies ?? []).join() || always !== (was?.cookies === "always");
    const own: Pick<ConfigPatch, "player"> =
      mode === "proxy" && player && changed
        ? { player: { newRequesters: "import", ...was, trustedProxies: list, cookies: always ? "always" : undefined } }
        : {};
    try {
      await call(api.config.$put({ json: { access: access(), ...own, secrets, step: page.next } }));
      await page.onSaved();
    } catch (e) {
      setErr(errText(e));
    }
  };

  const sites = useQuery(targetsQuery);
  const names = sites.data ?? [];
  /** while the list is on its way, or why there is none */
  const waiting = sites.error ? (
    <Notice kind="error">The list of addresses: {errText(sites.error)}</Notice>
  ) : sites.isPending ? (
    <p className="muted">
      <Spinner /> Looking up the ports…
    </p>
  ) : null;
  const example = kind ?? kindOf(proxy?.title);
  const sitesFor = names.map((n) => ({ ...n, name: `${hosts[n.key] ?? n.host}.example.com` }));
  const panelPort = names.find((n) => n.key === "panel")?.port ?? 8080;
  const targets = waiting ?? (
    <>
      <Pairs
        rows={names.map((n) => ({
          key: n.key,
          name: n.title,
          value: n.port ? <code>{`http://${host}:${n.port}`}</code> : <span className="muted">port not known</span>,
        }))}
      />
      {names.some((n) => !n.port) ? (
        <p className="muted" id="port-unknown">
          "Port not known" is a service of your own: Apply looks its port up, and finds none if the container publishes
          none.
        </p>
      ) : null}
    </>
  );

  return (
    <>
      <PageHead title="Access">How you reach Jellyfin and this panel, at home and on the way.</PageHead>
      <Saved show={page.saved} />
      <section className="card">
        <Choice
          name="mode"
          value={mode}
          onChange={(m) => {
            setMode(m);
            check.reset();
          }}
          options={[
            {
              value: "lan",
              label: (
                <>
                  Only at home (LAN)
                  <Term id="lan" />
                </>
              ),
              hint: "Recommended to start. Devices at home only, http://this-host:port, no certificates.",
            },
            {
              value: "domain",
              label: "Own domain",
              hint: (
                <>
                  Loge runs Caddy with automatic HTTPS
                  <Term id="certificates" />. Ports 80 and 443 must be free on this host (a NAS's own web page or
                  another reverse proxy often has them) and forwarded by your router.
                </>
              ),
            },
            {
              value: "proxy",
              label: (
                <>
                  I already have a reverse proxy
                  <Term id="reverseProxy" />
                </>
              ),
              hint: "Traefik, Caddy, Nginx Proxy Manager, your NAS's own, …",
            },
            ...(tsFound
              ? [
                  {
                    value: "tailscale" as const,
                    label: (
                      <>
                        Tailscale
                        <Term id="tailscale" />
                      </>
                    ),
                    hint: ts.data?.ok
                      ? `HTTPS on ${ts.data.name}, for the devices in your tailnet`
                      : "found on this host, but not ready yet (see below)",
                  },
                ]
              : []),
          ]}
        />
        {ts.isPending ? (
          <p className="muted">
            <Spinner /> Looking for Tailscale on this host…
          </p>
        ) : null}
        {ts.error ? <Notice kind="error">Tailscale: {errText(ts.error)}</Notice> : null}
        {ts.data?.found && !ts.data.ok ? (
          <Notice kind="warn">
            Tailscale: {ts.data.reason}{" "}
            <button type="button" onClick={() => ts.refetch()} disabled={ts.isFetching}>
              Check again
            </button>
          </Notice>
        ) : null}
        {proxy && (mode === "lan" || mode === "domain") ? (
          <Notice kind="info">
            <span id="proxy-found">
              {proxy.title} already runs on this host (container {proxy.container}). To reach Loge from outside, let it
              do that: pick "I already have a reverse proxy" and Loge shows what to point it at.
            </span>{" "}
            <button
              type="button"
              id="use-proxy"
              onClick={() => {
                setMode("proxy");
                check.reset();
              }}
            >
              Use my reverse proxy
            </button>
          </Notice>
        ) : null}
        {mode === "domain" && taken.length ? (
          <Notice kind="warn">
            <span id="ports-taken">
              {taken.length === 1 ? `Port ${taken[0]?.port} is` : "Ports 80 and 443 are"} already taken on this host, by{" "}
              {[...new Set(taken.map((t) => `the container ${t.container}`))].join(" and ")}. Loge's Caddy needs both
              and could not start. Free them first, or pick "I already have a reverse proxy".
            </span>
          </Notice>
        ) : null}
        {local && (mode === "lan" || mode === "proxy") && front.isSuccess && !front.data.lan ? (
          <p className="muted" id="host-unknown">
            You opened this panel on the server itself, and Loge could not find the server's address on your network.
            Other devices need that address (it looks like 192.168.1.20; your router lists it) in place of "
            {HOST_PLACEHOLDER}".
          </p>
        ) : null}
        {mode === "lan" ? (
          <>
            {targets}
            <p className="muted" id="lan-away">
              Away from home (family elsewhere, phones on mobile data) nothing is reachable. For that pick Own domain,
              or install Tailscale
              <Term id="tailscale" /> on this host and reload this page. You can change this any time under Settings.
            </p>
          </>
        ) : null}
        {mode === "proxy" ? (
          <>
            <p>Point your proxy at these targets on this host. The download apps stay LAN-only on purpose.</p>
            {targets}
            <p>Ready to copy. Put your own domain in place of example.com:</p>
            <CopyText id="proxy-example" label="Copy" text={proxyExample(example, sitesFor, host)}>
              <select
                id="proxy-kind"
                aria-label="Your reverse proxy"
                value={example}
                onChange={(e) => setKind(e.target.value as ProxyKind)}
              >
                {PROXY_KINDS.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.label}
                  </option>
                ))}
              </select>
            </CopyText>
            <p className="muted" id="proxy-hint">
              {HINTS[example]}
            </p>
            <p className="muted">
              This panel sees every visitor who comes through your proxy as the same one. After too many wrong passwords
              it refuses all of them for five minutes; at {`http://${host}:${panelPort}`} it does not.
            </p>
          </>
        ) : null}
        {mode === "tailscale" && ts.data?.ok ? (
          <>
            <p>
              Tailscale on this host serves these addresses with HTTPS. Only devices signed in to your tailnet reach
              them; nothing is published to the internet (no Funnel). The download apps stay LAN-only.
            </p>
            <Pairs rows={ts.data.entries.map((e) => ({ key: e.key, name: e.title, value: <code>{e.url}</code> }))} />
            {ts.data.conflicts.map((c) => (
              <Notice key={c} kind="error">
                {c}
              </Notice>
            ))}
            <details className="advanced" open={ts.data.conflicts.length > 0}>
              <summary>Ports on the tailnet name</summary>
              <div className="grid2">
                {(["jellyfin", "seerr", "audiobooks", "panel", ...(player ? (["player"] as const) : [])] as const).map(
                  (k) => (
                    <Field
                      key={k}
                      label={
                        {
                          jellyfin: "Jellyfin",
                          seerr: "Requests",
                          audiobooks: "Audiobooks",
                          panel: "Panel",
                          player: "Player",
                        }[k]
                      }
                    >
                      <Text
                        type="number"
                        className="short"
                        value={tsPorts[k] ?? PLAYER_TS_PORT}
                        onChange={(v) => setTsPorts({ ...tsPorts, [k]: Number(v) })}
                      />
                    </Field>
                  ),
                )}
              </div>
              <div className="actions">
                <button type="button" onClick={() => ts.refetch()} disabled={ts.isFetching}>
                  {ts.isFetching ? <Spinner /> : null} Check again
                </button>
              </div>
            </details>
            <label className="check">
              <input
                type="checkbox"
                id="ts-allow"
                checked={tsAllowed}
                onChange={(e) => setTsAllowed(e.target.checked)}
              />
              <span>
                Let Loge add these entries to Tailscale Serve on this host (Apply does it). Your own Serve entries stay;
                switching to another way later removes Loge's again. Tailscale's certificates are public: the name{" "}
                <code>{ts.data.name}</code> shows up in certificate logs.
              </span>
            </label>
          </>
        ) : null}
        {mode === "domain" ? (
          <>
            <div className="grid2">
              <Field label="Domain" hint="Loge uses one name per service below it.">
                <Text id="domain" value={domain} onChange={setDomain} placeholder="example.com" />
              </Field>
              <Field label="E-mail for certificate notices (optional)">
                <Text id="email" type="email" value={email} onChange={setEmail} />
              </Field>
            </div>
            <p>Create these DNS records (A/AAAA to your public IP) and forward ports 80 and 443 to this host:</p>
            {waiting}
            <Pairs
              rows={names.map((n) => ({
                key: n.key,
                name: n.title,
                value: (
                  <span className="hostname">
                    <Text
                      className="short"
                      label={`Host name for ${n.title}`}
                      value={hosts[n.key] ?? n.host}
                      onChange={(v) => setHosts({ ...hosts, [n.key]: v })}
                    />
                    <code>.{domain || "example.com"}</code>
                  </span>
                ),
              }))}
            />
            <details className="advanced" open={caKind !== "le"}>
              <summary>Certificate authority</summary>
              <Choice
                name="ca"
                value={caKind}
                onChange={setCaKind}
                options={[
                  { value: "le", label: "Let's Encrypt" },
                  { value: "staging", label: "Let's Encrypt staging", hint: "for testing; browsers will warn" },
                  { value: "custom", label: "Other ACME server", hint: "a private CA or a test server" },
                ]}
              />
              {caKind === "custom" ? (
                <>
                  <Field label="ACME directory URL">
                    <Text id="acmeca" value={caUrl} onChange={setCaUrl} />
                  </Field>
                  <Field
                    label="Its root certificate (PEM, optional)"
                    hint={page.cfg.secrets.acmeRoot ? "Saved. Paste a new one to replace it." : undefined}
                  >
                    <textarea id="acmeroot" rows={4} value={root} onChange={(e) => setRoot(e.target.value)} />
                  </Field>
                </>
              ) : null}
            </details>
            <div className="actions">
              <button type="button" id="check" onClick={() => check.mutate()} disabled={check.isPending || !domain}>
                {check.isPending ? (
                  <>
                    <Spinner /> Checking…
                  </>
                ) : (
                  "Check DNS and ports"
                )}
              </button>
            </div>
            {check.error ? <Notice kind="error">{errText(check.error)}</Notice> : null}
            {check.data ? (
              <>
                <div className="grid2">
                  <div>
                    <h3>DNS (public)</h3>
                    <Checks lines={check.data.dns.map((l) => ({ ok: l.ok, text: `${l.host}: ${l.detail}` }))} />
                  </div>
                  <div>
                    <h3>Ports 80 / 443</h3>
                    <Checks lines={check.data.ports.map((l) => ({ ok: l.ok, text: `${l.host}: ${l.detail}` }))} />
                  </div>
                </div>
                {check.data.ports.some((l) => !l.ok) && check.data.dns.every((l) => l.ok) ? (
                  <Notice kind="warn">
                    Some routers cannot reach their own public address from inside (no NAT loopback). If the forwarding
                    is set up, try from outside (a phone without Wi-Fi) and save anyway.
                  </Notice>
                ) : null}
              </>
            ) : null}
          </>
        ) : null}
        {mode === "proxy" ? null : (
          <details
            id="remote-sources"
            className="advanced"
            open={advanced}
            onToggle={(e) => setAdvanced(e.currentTarget.open)}
          >
            <summary>Advanced: who counts as away from home</summary>
            <p>
              Jellyfin plays in full quality at home and adapts to the line for visitors from outside ("Auto" in its
              apps). Devices that come in through Tailscale Serve count as outside by themselves. If a router or VPN
              gateway on your LAN hands remote devices on under its own address (a Tailscale subnet router does), list
              that address here, and everything arriving from it counts as outside too.
            </p>
            <Field
              label="LAN addresses that count as remote"
              hint="Addresses or networks, separated by commas. Empty: none."
            >
              <Text id="remote" value={remote} onChange={setRemote} placeholder="192.168.20.10" />
            </Field>
          </details>
        )}
      </section>
      {player && mode === "proxy" ? (
        <PlayerProxy
          trusted={trusted}
          setTrusted={setTrusted}
          always={always}
          setAlways={setAlways}
          here={front.data ? { gateway: front.data.gateway, lan: front.data.lan } : null}
          address={`http://${host}:8090`}
        />
      ) : null}
      {player ? <Findable on={findable} set={setFindable} saved={init?.discovery ?? true} now={search.data} /> : null}
      {player && app.data ? <OnPhone {...app.data} /> : null}
      {err ? <Notice kind="error">{err}</Notice> : null}
      <div className="actions">
        <button type="button" id="save" className="primary" onClick={save}>
          {page.saveLabel}
        </button>
      </div>
    </>
  );
}

const addresses = (text: string) =>
  text
    .split(/[\s,;]+/)
    .map((x) => x.trim())
    .filter(Boolean);

/** What the player has to know about the user's own proxy (docs/player.md §0.3 D6 and D8). */
function PlayerProxy(p: {
  trusted: string;
  setTrusted: (v: string) => void;
  always: boolean;
  setAlways: (v: boolean) => void;
  /** this server's addresses as the player sees them; null while they are looked up */
  here: { gateway: string | null; lan: string | null } | null;
  address: string;
}) {
  const list = addresses(p.trusted);
  const here = p.here?.gateway ? [p.here.gateway, p.here.lan].filter((a): a is string => !!a) : [];
  const missing = here.filter((a) => !list.includes(a));
  const wide = list.filter((a) => a.includes("/"));
  // an advanced setting that is on is shown; after that the user decides
  const [open, setOpen] = useState(p.always);
  return (
    <section className="card" id="player-proxy">
      <h2>The player behind your proxy</h2>
      {list.length ? null : (
        <Notice kind="warn">
          <span id="proxy-untrusted">
            The player does not know your proxy yet. To it every visitor from outside is the same one: a stranger's
            wrong passwords lock everybody out for a while. And it does not notice HTTPS, so its sign-in cookie is not
            limited to encrypted connections.
          </span>
        </Notice>
      )}
      <Field
        label="Your proxy's address"
        hint="The player believes this address, and no other, about who is visiting and whether over HTTPS. Several with commas. Empty: nobody."
      >
        <Text id="trusted-proxies" value={p.trusted} onChange={p.setTrusted} placeholder="192.168.20.10" />
      </Field>
      {missing.length ? (
        <div className="actions">
          <button
            type="button"
            id="proxy-here"
            onClick={() => p.setTrusted([...list, ...missing].join(", "))}
            aria-describedby="proxy-where"
          >
            My proxy runs on this server
          </button>
        </div>
      ) : null}
      <p className="muted" id="proxy-where">
        {here.length
          ? `A proxy on this server, also one in a container, reaches the player from ${here.join(" or ")}. `
          : p.here
            ? "If your proxy runs on this server, come back here after the first Apply: Loge then knows its address. "
            : ""}
        A proxy on another device has that device's address in your network.
      </p>
      {wide.length ? (
        <Notice kind="warn">
          <span id="proxy-wide">
            Every device in {wide.join(" and ")} then counts as your proxy and can pass itself off as anybody. Your
            proxy's own address is enough.
          </span>
        </Notice>
      ) : null}
      {list.length ? (
        <p className="muted">
          Keep port 8090 closed to the internet, so that your proxy is the only way in. Whoever uses its HTTPS address
          signs in to the player once more after the next Apply.
        </p>
      ) : null}
      <details className="advanced" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary>My proxy does not say that it serves HTTPS</summary>
        <p>
          Nearly all do, with the header <code>X-Forwarded-Proto</code>. Tick this only if yours cannot.
        </p>
        <label className="check">
          <input
            type="checkbox"
            id="cookies-always"
            checked={p.always}
            onChange={(e) => p.setAlways(e.target.checked)}
          />
          <span>
            Treat every visit to the player as HTTPS.{" "}
            <small className="muted">
              Signing in to the player at {p.address} then no longer works, only at your proxy's HTTPS address. This
              panel is not affected.
            </small>
          </span>
        </label>
      </details>
    </section>
  );
}

type Search = { state: string; text: string; addresses: string[] } | null | undefined;

/** "Find Loge at home": the switch, and what the container behind it says (docs/player.md §2.4.2). */
function Findable(p: { on: boolean; set: (on: boolean) => void; saved: boolean; now: Search }) {
  const kind = p.now?.state === "on" ? "ok" : p.now?.state === "unsupported" ? "info" : "warn";
  // what the page shows was saved, and it is not about to change: then the state on the host says something
  const told = p.now && p.on && p.saved && p.now.state !== "off" && p.now.state !== "missing";
  return (
    <section className="card" id="findable">
      <h2>Find Loge at home</h2>
      {p.now?.state === "unsupported" ? null : (
        <label className="check">
          <input type="checkbox" id="discovery" checked={p.on} onChange={(e) => p.set(e.target.checked)} />
          <span>
            Loge's apps find this server by themselves, so nobody has to type its address.{" "}
            <small className="muted">
              A small container tells your home network the name "Loge", the address, the port and a random number. No
              names, no keys, nothing to the internet. Switched off, the next Apply removes it.
            </small>
          </span>
        </label>
      )}
      {told ? (
        <Notice kind={kind}>
          <span id="discovery-state">
            {p.now?.text}
            {p.now?.addresses.length ? ` Address: ${p.now.addresses.join(", ")}.` : ""}
          </span>
        </Notice>
      ) : p.on && p.now && p.now.state !== "unsupported" ? (
        <p className="muted" id="discovery-state">
          Starts with the next Apply.
        </p>
      ) : null}
    </section>
  );
}

const KINDS = { home: "At home", tailnet: "Tailscale", domain: "Own domain" };

/** The code that brings an app, or a phone's camera, to this server (docs/player.md §2.4.4). */
function OnPhone(p: { serverId: string; addresses: { kind: keyof typeof KINDS; url: string }[] }) {
  const list = [...p.addresses];
  // Docker Desktop hides the computer's address from Loge. The one this page is open at leads here all the same.
  if (!list.some((a) => a.kind === "home") && HOME_IPV4.test(location.hostname))
    list.unshift({ kind: "home", url: `http://${location.hostname}:8090` });
  const domain = list.find((a) => a.kind === "domain");
  // first the one a camera opens: with a domain it works from everywhere
  const link = appLink(p.serverId, [...(domain ? [domain.url] : []), ...list.map((a) => a.url)]);
  const tailnet = list.find((a) => a.kind === "tailnet");
  const machine = tailnet ? new URL(tailnet.url).hostname.split(".")[0] : undefined;
  return (
    <section className="card" id="on-phone">
      <h2>Loge on a phone</h2>
      {link ? (
        <div className="on-phone">
          <QrCode text={link} label="Code with this server's addresses" />
          <div>
            <p>
              Scan this code in the Loge app and confirm the address it shows. It is
              {list.length > 1 ? " one of those below" : " the one below"}. Then the app knows this server
              {list.length > 1 ? ", at home and on the way, and asks again before you sign in at another address" : ""}.
              The phone's camera opens the player in the browser instead. There is no password in the code: everybody
              still signs in.
            </p>
            <Pairs rows={list.map((a) => ({ key: a.url, name: KINDS[a.kind] ?? "", value: <code>{a.url}</code> }))} />
            {tailnet && machine !== "loge" ? (
              <p className="muted" id="short-name">
                A machine called "loge" in Tailscale is suggested by the app itself, without a code. This one is called
                "{machine}". If you rename it there, run Apply again: every Tailscale address of this server changes
                with it, for Jellyfin's apps too.
              </p>
            ) : null}
          </div>
        </div>
      ) : (
        <p className="muted">The code is here after the next Apply.</p>
      )}
    </section>
  );
}
