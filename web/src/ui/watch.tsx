// "Watch": the way from the panel to the films, for the person at this screen (the card on Services, where the wizard
// ends) and for everyone else in the house (a box next to each person on Profiles).
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { api, call, configQuery, frontQuery } from "../lib/api.ts";
import { desktop } from "../lib/edition.ts";
import { HOST_PLACEHOLDER } from "../lib/host.ts";
import { type At, type Kind, type WatchAt, watchAt } from "../lib/watch-at.ts";
import { Notice, Pairs, Spinner } from "./form.tsx";
import { QrCode } from "./qr.tsx";
import { HostUnknown } from "./tv.tsx";

const WHERE: Record<Kind, string> = { home: "At home", tailnet: "On your tailnet", domain: "From anywhere" };

/** Undefined while the answers are on their way. Null on Loge Desktop, which has its own way in and no such addresses. */
export function useWatchAt(): WatchAt | null | undefined {
  const { data: cfg } = useSuspenseQuery(configQuery);
  const player = cfg.config.plugins?.includes("player") ?? false;
  const services = useQuery({ queryKey: ["services"], queryFn: () => call(api.services.$get()) });
  const front = useQuery({ ...frontQuery, enabled: !desktop });
  const app = useQuery({ queryKey: ["app"], queryFn: () => call(api.access.app.$get()), enabled: player && !desktop });
  if (desktop) return null;
  // without the last two there still is an address, only not always the best one
  if (!services.data) return services.isError ? null : undefined;
  if (front.isPending || (player && app.isPending)) return undefined;
  return watchAt({
    config: cfg.config,
    services: services.data,
    lan: front.data?.lan,
    app: app.data,
    here: location,
  });
}

function Addresses(p: { id: string; at: WatchAt; list: At[] }) {
  // only the user knows it
  if (p.at.theirs && !p.list.length)
    return (
      <p id={`${p.id}-own`}>
        {p.at.theirs === "proxy"
          ? "The player's address at your reverse proxy. Only there does it take a sign-in, as set under Access."
          : "The address you already use for your Jellyfin."}
      </p>
    );
  const port = p.at.app === "player" ? 8090 : 8096;
  const rows = p.list.length ? p.list : [{ kind: "home" as const, url: `http://${HOST_PLACEHOLDER}:${port}` }];
  return (
    <>
      <Pairs
        rows={rows.map((a) => ({
          key: a.url,
          name: WHERE[a.kind],
          value: <code className="address">{a.url}</code>,
        }))}
      />
      {p.list.length ? null : <HostUnknown id={`${p.id}-unknown`} />}
    </>
  );
}

/** On top of Services: the first thing after the wizard, and the way back to the films later. */
export function Watch() {
  const { data: cfg } = useSuspenseQuery(configQuery);
  const at = useWatchAt();
  if (!at) return null;
  const c = cfg.config;
  const player = at.app === "player";
  const mode = c.access?.mode ?? "lan";
  return (
    <section className="card" id="watch">
      <div className="between">
        <h2>Watch</h2>
        {at.running && at.watch ? (
          <a className="button primary" id="watch-now" href={at.watch} target="_blank" rel="noopener noreferrer">
            Watch now
          </a>
        ) : null}
      </div>
      <p>
        {player ? "Your films and series are in Loge's player." : "Your films and series are in Jellyfin."}{" "}
        {at.running ? "It opens in any browser." : "It is not running right now: its line below says more."}
        {at.ownLogin ? " Sign in there with a user of your own Jellyfin." : ""}
      </p>
      <p className="muted">On another computer, a tablet or a phone, open:</p>
      <Addresses id="watch" at={at} list={at.addresses} />
      {mode === "lan" ? (
        <small className="hint">
          This works at home only. For a way in from elsewhere see <Link to="/access">Settings → Access</Link>.
        </small>
      ) : mode === "proxy" && !at.theirs ? (
        <small className="hint">
          From outside, use the name your reverse proxy serves {player ? "the player" : "Jellyfin"} under.
        </small>
      ) : null}
      <p id="watch-family">
        {c.profiles?.length ? (
          <>
            For everyone else in the house, <Link to="/profiles">Profiles</Link> shows how each person gets in, with a
            code for their phone.
          </>
        ) : (
          <>
            Does someone else watch here? Give everyone a <Link to="/profiles">profile</Link>: their own history and
            list, and a code that brings their phone here.
          </>
        )}
      </p>
    </section>
  );
}

export type Lock = "open" | "pin" | "password" | "unset" | null;

/** Whether this person gets in at all, and if so, how. In the words of the page they see. */
function signIn(p: Person, at: WatchAt): { ready: boolean; atHomeOnly: boolean; text: ReactNode } {
  const no = (text: ReactNode) => ({ ready: false, atHomeOnly: true, text });
  const real = p.lock === "password";
  if (p.locked) return no(`${p.name} is locked out after too many wrong tries. Set a new PIN or password first.`);
  if (!p.lock || p.lock === "unset" || (!real && !p.home)) return no(`Set a password for ${p.name} first.`);
  const player = at.app === "player";
  if (p.pending)
    return no(
      <>
        What is saved is not in use yet. <Link to="/apply">Apply</Link> it first: then this box says how {p.name} gets
        in.
      </>,
    );
  if (player && p.hidden && !real)
    return no(`Set a password with at least ${p.passwordMin} characters for ${p.name} first: the note below says why.`);
  if (player && p.open === "never" && p.lock === "open")
    return no(`Set a PIN or password for ${p.name} first: the player asks everyone for one.`);
  const secret = real ? "password" : "PIN";
  const name = <b>{p.name}</b>;
  const tiles = player && p.open !== "never" && p.home && !p.hidden;
  const text = tiles ? (
    p.lock === "open" ? (
      <>Choose {name}. There is nothing to type.</>
    ) : (
      <>
        Choose {name} and type the {secret}.{real ? " Away from home, type the name, too." : ""}
      </>
    )
  ) : p.lock === "open" ? (
    <>Sign in as {name} and leave the password empty.</>
  ) : (
    <>
      Sign in as {name} with the {secret}
      {real ? "" : " in place of a password"}.
    </>
  );
  return { ready: true, atHomeOnly: !real, text };
}

interface Person {
  name: string;
  lock: Lock;
  locked: boolean;
  /** Loge can tell who is at home (src/wire/household.ts) */
  home: boolean;
  /** Docker hides who is asking, so the player opens nothing without a real password */
  hidden: boolean;
  open: "never" | "home" | "tailnet";
  passwordMin: number;
  /** what is saved is not what runs, or the last Apply did not get that far: names and rules may still be the old ones */
  pending: boolean;
}

/** What to tell one person: where to go, and what to do there. */
export function HowToWatch(p: Person) {
  const at = useWatchAt();
  if (at === undefined)
    return (
      <p>
        <Spinner />
      </p>
    );
  // storage or Jellyfin is missing: setup has not come this far
  if (!at) return <Notice kind="warn">Loge cannot say right now where people watch. Look at Services first.</Notice>;
  // the people of the user's own Jellyfin need a password, too, and get it here
  const how = signIn(p, at);
  if (!how.ready) return <p className="watch-as">{how.text}</p>;
  const tailnet = p.open === "tailnet" && at.app === "player";
  const list = at.addresses.filter((a) => !how.atHomeOnly || a.kind === "home" || (a.kind === "tailnet" && tailnet));
  const code = list.length ? at.code(how.atHomeOnly) : null;
  return (
    <div className={`watch-as${code ? " on-phone" : ""}`}>
      {code ? (
        <QrCode text={code} label={`Code that opens ${at.app === "player" ? "the player" : "Jellyfin"}`} />
      ) : null}
      <div>
        <ol className="bullets">
          <li>
            {code ? "Scan this code with the phone's camera, or open this address" : "Open this address"} in a browser:
            <Addresses id="watch-as" at={at} list={list} />
          </li>
          <li>{how.text}</li>
        </ol>
        {how.atHomeOnly ? (
          <p className="muted">
            This works at home{tailnet ? " and over Tailscale" : ""} only. With a password of {p.passwordMin} characters
            or more {p.name} can also watch elsewhere, if Loge has a way in from there.
          </p>
        ) : null}
        <p className="muted">
          On a TV, use the Jellyfin app and "Connect a TV or phone" above. The code has no password in it.
        </p>
      </div>
    </div>
  );
}
