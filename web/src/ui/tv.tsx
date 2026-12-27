// "Watch on your TVs": what to do on a TV or phone once Loge runs. The Jellyfin app, the address it asks for, and
// which login to type. Shown after a passed final test and on the Services page.
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api, call, configQuery, frontQuery } from "../lib/api.ts";
import { HOST_PLACEHOLDER } from "../lib/host.ts";
import { watchesVideo } from "../lib/steps.ts";
import { homeHost } from "../lib/watch-at.ts";
import { Pairs } from "./form.tsx";

/** The address bar does not say it, and Loge does not know it either. */
export function HostUnknown(p: { id: string }) {
  return (
    <small className="hint" id={p.id}>
      Loge could not find this server's address on your home network. Look it up in your router or in the server's
      network settings (it looks like 192.168.1.20) and put it in place of "{HOST_PLACEHOLDER}".
    </small>
  );
}

export function WatchOnTv() {
  const { data: cfg } = useSuspenseQuery(configQuery);
  const c = cfg.config;
  const front = useQuery(frontQuery);
  const services = useQuery({ queryKey: ["services"], queryFn: () => call(api.services.$get()) });
  const login = useQuery({ queryKey: ["apps-login"], queryFn: () => call(api["apps-login"].$get()) });
  const own = !!c.adopt?.jellyfin;
  // the Jellyfin this install uses: the user's own once it is adopted, even while a container of Loge's is still around
  const jf = services.data?.find((s) => s.id === "jellyfin" && s.adopted === own);
  // nothing to watch with (audiobooks only has its own apps), or setup has not come this far
  if (!c.storage || !jf || !watchesVideo(c)) return null;

  const host = homeHost(location, front.data?.lan);
  // Loge's own Jellyfin is on 8096 unless told otherwise; where the user's own is published only they know when
  // Loge found no port for it
  const port = jf.port ?? (own ? null : 8096);
  const home = port ? `http://${host ?? HOST_PLACEHOLDER}:${port}` : null;
  const a = c.access;
  const away =
    a?.mode === "domain" && a.domain
      ? `https://${a.hosts?.jellyfin ?? "watch"}.${a.domain}`
      : a?.mode === "tailscale" && jf.tailnet
        ? jf.tailnet
        : null;
  return (
    <section className="card" id="watch-on-tv">
      <h2>Watch on your TVs and phones</h2>
      <ol className="bullets">
        <li>
          Install the <b>Jellyfin</b> app from the app store of the TV, streaming stick, phone or tablet (LG, Samsung,
          Android TV, Fire TV, Apple TV and Roku have it). A browser works too.
        </li>
        <li>
          When the app asks for the server, type this address:
          <Pairs
            rows={[
              {
                key: "home",
                name: away ? "At home" : "Server",
                value: home ? (
                  <code id="tv-address">{home}</code>
                ) : (
                  <span id="tv-address-own">the address you already use for your Jellyfin</span>
                ),
              },
              ...(away
                ? [
                    {
                      key: "away",
                      name: a?.mode === "tailscale" ? "On your tailnet" : "From anywhere",
                      value: <code id="tv-address-away">{away}</code>,
                    },
                  ]
                : []),
            ]}
          />
          {home && !front.isPending && !host ? <HostUnknown id="tv-address-unknown" /> : null}
          {a?.mode === "lan" || !a ? (
            <small className="hint">
              This works at home only. Devices elsewhere need another way in: see Settings → Access.
            </small>
          ) : null}
          {a?.mode === "proxy" ? (
            <small className="hint">From outside, use the name your reverse proxy serves Jellyfin under.</small>
          ) : null}
        </li>
        <li>
          {own ? (
            <>Sign in with a user of your own Jellyfin, as before.</>
          ) : c.profiles?.length ? (
            <span id="tv-profiles">
              Choose <b>Quick Connect</b> in the app. It shows a code: type it in under{" "}
              <Link to="/profiles">Settings → Profiles</Link>, "Connect a TV or phone", next to the person who watches
              there. No password to type on the remote.
            </span>
          ) : (
            <>
              Sign in as <code>{login.data?.user ?? c.admin?.user ?? "admin"}</code> with the password shown under
              "Login for apps" on the Services page. That login is Jellyfin's administrator: fine on your own TV. For
              everyone else add <Link to="/profiles">profiles</Link> first, so everyone has their own watch history and
              nobody can change the server from the sofa.
            </>
          )}
        </li>
      </ol>
    </section>
  );
}
