// Who watches: one profile per person, each with an account in Jellyfin (src/wire/household.ts). Names and what someone
// may add are configuration and take effect with Apply; a PIN and signing a TV in work at once.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { api, type ConfigPatch, call, errText } from "../../lib/api.ts";
import { Choice, Field, Notice, Text } from "../../ui/form.tsx";
import { Icon } from "../../ui/icon.tsx";
import { PageHead, Saved, usePage } from "../../ui/page.tsx";
import { HowToWatch } from "../../ui/watch.tsx";

export const Route = createFileRoute("/_app/profiles")({ component: ProfilesPage });

type Profile = NonNullable<ConfigPatch["profiles"]>[number];
type OpenProfiles = NonNullable<NonNullable<ConfigPatch["player"]>["openProfiles"]>;
type NewRequesters = NonNullable<NonNullable<ConfigPatch["player"]>["newRequesters"]>;
type NewTitles = NonNullable<Profile["newTitles"]>;

const NEW_TITLES: { value: NewTitles; label: string }[] = [
  { value: "ask", label: "asks first" },
  { value: "auto", label: "adds titles at once" },
  { value: "none", label: "only watches" },
];

/** What each of them means here: it depends on what adds titles at all. Null when nothing does. */
function meanings(on: {
  requests: boolean;
  ownSeerr: boolean;
  favourites: boolean;
  newcomers: NewRequesters | null;
}): Record<NewTitles, string> | null {
  if (!on.requests && !on.favourites) return null;
  if (!on.requests)
    return {
      ask: "a film they mark as a favourite is not downloaded.",
      auto: "a film they mark as a favourite is downloaded and kept, without you seeing it first.",
      none: "for now the same as asking first, which only means something once Requests is on.",
    };
  const kept = on.favourites ? " A film they mark as a favourite is downloaded and kept, too." : "";
  if (on.ownSeerr) {
    // Loge gives nobody rights there, except whom it makes a user at their first request (src/player/routes/requests.ts)
    const who =
      on.newcomers === "admin"
        ? "can request films and series once you have added them to your own Seerr."
        : "can request films and series.";
    return {
      ask: `${who} Your own Seerr decides whether a request waits for you.`,
      auto:
        on.newcomers === "auto"
          ? `what they request is downloaded without you seeing it first, unless they have a user in your own Seerr already: then its rights count.${kept}`
          : `${who} Your own Seerr decides here, too.${kept}`,
      none: "Loge's player offers them no requests.",
    };
  }
  return {
    ask: "can request films and series. Each request waits in Seerr until you approve it.",
    auto: `what they request is downloaded without you seeing it first.${kept}`,
    none: "watches what is there and cannot request anything.",
  };
}

/** Not crypto.randomUUID: the panel is often opened over plain HTTP, where browsers leave that out. */
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => (b % 36).toString(36)).join("");

/** Why a name will not do, before it is saved: the server's own words for it are for a file (src/config.ts). */
function nameProblem(name: string, others: readonly Profile[], admin: string | undefined): string | null {
  const is = (x: string | undefined) => x?.trim().toLowerCase() === name.trim().toLowerCase();
  if (is(admin))
    return `“${name.trim()}” is already your login for this panel, and a profile needs a name of its own. Add an initial, for example “${name.trim()} B”.`;
  return others.some((x) => is(x.name)) ? `There is already a profile called “${name.trim()}”.` : null;
}

function ProfilesPage() {
  const page = usePage("/profiles");
  const c = page.cfg.config;
  const saved = c.profiles ?? [];
  const [people, setPeople] = useState<Profile[]>(saved);
  const [name, setName] = useState("");
  const [err, setErr] = useState("");
  const [nameErr, setNameErr] = useState("");
  // over Tailscale only by the way in Loge makes itself: elsewhere the setting means "at home" (src/wire/player.ts)
  const tailnet = c.access?.mode === "tailscale";
  const before: OpenProfiles =
    c.player?.openProfiles === "tailnet" && !tailnet ? "home" : (c.player?.openProfiles ?? "home");
  const [openProfiles, setOpenProfiles] = useState<OpenProfiles>(before);
  const asksBefore: NewRequesters = c.player?.newRequesters ?? "import";
  const [newRequesters, setNewRequesters] = useState<NewRequesters>(asksBefore);
  const status = useQuery({ queryKey: ["profiles"], queryFn: () => call(api.profiles.$get()) });
  const s = status.data;
  const means = s?.newTitles
    ? meanings({
        requests: !!c.plugins?.includes("requests"),
        ownSeerr: s.ownSeerr,
        favourites: !!c.plugins?.includes("favourites"),
        // only the player makes somebody a user there
        newcomers: s.player ? newRequesters : null,
      })
    : null;
  const change = (id: string, patch: Partial<Profile>) =>
    setPeople((all) => all.map((p) => (p.id === id ? { ...p, ...patch } : p)));

  /** The list with the name that was typed; null when that one will not do. */
  const add = () => {
    const n = name.trim();
    if (!n) return people;
    const why = nameProblem(n, people, c.admin?.user);
    setNameErr(why ?? "");
    if (why) return null;
    // the first one is whoever sets Loge up: they need not ask themselves
    const next = [...people, { id: newId(), name: n, newTitles: people.length ? ("ask" as const) : ("auto" as const) }];
    setPeople(next);
    setName("");
    return next;
  };

  const save = async () => {
    setErr("");
    // a name typed and not added yet counts: leaving it out would lose it without a word
    const list = add();
    if (!list) return;
    const why = list.map((p, i) => nameProblem(p.name, list.slice(0, i), c.admin?.user)).find((x) => x);
    if (why) return setErr(why);
    try {
      // the section is saved as a whole: what else is in it stays
      const changed = {
        ...(openProfiles === before ? {} : { openProfiles }),
        ...(newRequesters === asksBefore ? {} : { newRequesters }),
      };
      const player = Object.keys(changed).length ? { player: { ...c.player, ...changed } } : {};
      await call(api.config.$put({ json: { profiles: list, ...player, step: page.next } }));
      await page.onSaved();
      await status.refetch();
    } catch (e) {
      setErr(errText(e));
    }
  };

  return (
    <>
      <PageHead title="Who watches?">
        One profile per person: their own history, their own list. You can add people later, too.
      </PageHead>
      <Saved show={page.saved} />
      <section className="card">
        <h2 id="people">People</h2>
        {people.length && s?.newTitles ? (
          // for the eye only: each field below names itself
          <div className="person head" aria-hidden="true">
            <span>Name</span>
            <span>New titles</span>
          </div>
        ) : null}
        {people.length ? (
          <ul className="people" aria-labelledby="people">
            {people.map((p) => (
              <li key={p.id} data-profile={p.name}>
                <div className="person">
                  <Text label={`Name of ${p.name}`} value={p.name} onChange={(v) => change(p.id, { name: v })} />
                  {s?.newTitles ? (
                    <select
                      aria-label={`New titles: ${p.name}`}
                      aria-describedby={means ? "new-titles" : undefined}
                      value={p.newTitles ?? "ask"}
                      onChange={(e) => change(p.id, { newTitles: e.target.value as NewTitles })}
                    >
                      {NEW_TITLES.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  ) : null}
                  <button
                    type="button"
                    className="square"
                    aria-label={`Remove ${p.name}`}
                    onClick={() => setPeople(people.filter((x) => x.id !== p.id))}
                  >
                    <Icon name="cross" />
                  </button>
                </div>
                {saved.some((x) => x.id === p.id) && s ? (
                  <Account
                    id={p.id}
                    // as saved: a name being typed is nobody's yet
                    name={saved.find((x) => x.id === p.id)?.name ?? p.name}
                    status={s.list.find((x) => x.id === p.id)}
                    home={s.home}
                    tailnet={openProfiles === "tailnet"}
                    open={before}
                    hidden={s.hidden}
                    pending={s.pending}
                    pinMin={s.pinMin}
                    passwordMin={s.passwordMin}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted" id="start-with-you">
            Start with yourself. {c.admin?.user ? <>"{c.admin.user}"</> : "The administrator"} is the administrator and
            never shows up here: a profile opens with one click at home, so it cannot change any settings. What you have
            watched as the administrator so far stays there, and your own profile starts with an empty history.
          </p>
        )}
        {people.length && s?.newTitles ? (
          <div id="new-titles">
            {means ? (
              <>
                <p>What someone may add, under "New titles":</p>
                <ul className="bullets">
                  {NEW_TITLES.map((o) => (
                    <li key={o.value}>
                      <b>{o.label}</b>: {means[o.value]}
                    </li>
                  ))}
                </ul>
                <p className="muted">
                  The first person starts with "adds titles at once", because that is usually you. Everyone after that
                  starts with "asks first".
                </p>
              </>
            ) : (
              <p className="muted">
                "New titles" says what someone may add. It matters once Requests or Keep favourites is on, under "What
                for".
              </p>
            )}
          </div>
        ) : null}
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <Text
            id="new-person"
            label="Name of a new person"
            placeholder={people.length ? "Name" : "Your name"}
            value={name}
            onChange={(v) => {
              setName(v);
              setNameErr("");
            }}
          />
          <button type="submit" disabled={!name.trim() || people.length >= 20}>
            {people.length ? "Add" : "Add me"}
          </button>
        </form>
        {nameErr ? (
          <Notice kind="error">
            <span id="name-taken">{nameErr}</span>
          </Notice>
        ) : null}
        {saved.some((x) => !people.some((p) => p.id === x.id)) ? (
          <p className="muted" id="removed-note">
            Removed people can no longer sign in after the next Apply. Their history stays: add the same name again to
            bring it back.
          </p>
        ) : null}
      </section>
      {s?.player && s.newTitles && c.plugins?.includes("requests") && !page.wizard ? (
        <FirstRequest ownSeerr={s.ownSeerr} value={newRequesters} onChange={setNewRequesters} />
      ) : null}
      {s?.player && s.home && !page.wizard ? (
        <section className="card">
          <h2 id="open-profiles">Open profiles without signing in</h2>
          <Choice<OpenProfiles>
            name="openProfiles"
            labelledBy="open-profiles"
            value={openProfiles}
            onChange={setOpenProfiles}
            options={[
              { value: "never", label: "Never", hint: "Loge's player always asks for a name and a password or PIN." },
              {
                value: "home",
                label: "At home",
                hint: "On your home network the player starts with the profiles. Everywhere else it asks for a login.",
              },
              ...(tailnet
                ? [
                    {
                      value: "tailnet" as const,
                      label: "At home and over Tailscale",
                      hint: "Everyone who reaches Loge through Tailscale can then open a profile without a password, also people you shared this machine with.",
                    },
                  ]
                : []),
            ]}
          />
          <p className="muted">
            A profile with a PIN asks for it in any case. Over the open internet nothing opens without a login.
            {openProfiles === "tailnet" ? " Jellyfin's own apps still open such a profile at home only." : ""}
          </p>
        </section>
      ) : null}
      {s?.hidden && s.list.some((x) => x.lock !== "password") ? (
        <div id="addresses-hidden">
          <Notice kind="warn">
            Docker may be hiding who opens the player: so far everybody came with an address of Docker's own. The player
            then cannot tell who is at home. It shows them no profiles, and a PIN does not open one. If that happens on
            your home network, give each profile a password with at least {s.passwordMin} characters; people then sign
            in to the player with name and password.
          </Notice>
        </div>
      ) : null}
      <Rules
        home={s?.home ?? true}
        open={openProfiles}
        pinMin={s?.pinMin ?? 4}
        passwordMin={s?.passwordMin ?? 8}
        wizard={page.wizard}
      />
      {status.isError ? <Notice kind="warn">{errText(status.error)}</Notice> : null}
      {err ? <Notice kind="error">{err}</Notice> : null}
      <div className="actions">
        <button type="button" id="save" className="primary" onClick={save}>
          {page.saveLabel}
        </button>
      </div>
    </>
  );
}

/** What the first request of somebody Seerr does not know yet leads to (docs/player.md D11). */
function FirstRequest(p: { ownSeerr: boolean; value: NewRequesters; onChange: (v: NewRequesters) => void }) {
  return (
    <section className="card">
      <h2 id="first-request">When someone new asks for a title</h2>
      <p className="muted">
        {p.ownSeerr
          ? "This is about everyone who has no user in your Seerr yet, at their first request in Loge's player."
          : "This is about people who sign in to Loge's player with a Jellyfin account that is not in the list above. For the people in the list, the choice next to their name counts."}
      </p>
      <Choice<NewRequesters>
        name="newRequesters"
        labelledBy="first-request"
        value={p.value}
        onChange={p.onChange}
        options={[
          {
            value: "import",
            label: "They can ask, and you decide",
            hint: p.ownSeerr
              ? "Loge makes them a user in Seerr, with the rights your Seerr gives new users. Usually each request then waits for your approval."
              : "Loge makes them a user in Seerr. Each request waits there until you approve it.",
          },
          {
            value: "auto",
            label: "Approve everything automatically",
            hint: `Whatever they ask for is downloaded at once, without you seeing it first: this request and all later ones.${p.ownSeerr ? ' People who are set to "asks first" above still ask first.' : ""} Choosing something else later does not take it away from people who have it already; you do that in Seerr.`,
          },
          {
            value: "admin",
            label: "Only people you add yourself",
            hint: "The player refuses their requests until you import them in Seerr (Users → Import Jellyfin Users).",
          },
        ]}
      />
    </section>
  );
}

const WITHOUT_PIN: Record<OpenProfiles, string> = {
  never: "Without a PIN or password a profile opens only in Jellyfin's own apps, at home.",
  home: "Without a PIN a profile opens with one click, at home only.",
  tailnet: "Without a PIN a profile opens with one click, at home and over Tailscale.",
};

function Rules(p: { home: boolean; open: OpenProfiles; pinMin: number; passwordMin: number; wizard: boolean }) {
  return (
    <section className="card">
      <h2>PINs and passwords</h2>
      {p.home ? (
        <ul className="bullets">
          <li>{WITHOUT_PIN[p.open]}</li>
          <li>
            A PIN ({p.pinMin} to {p.passwordMin - 1} characters) keeps others in the house out. It works{" "}
            {p.open === "tailnet" ? "at home and over Tailscale" : "at home"} only.
          </li>
          <li>A password with {p.passwordMin} characters or more also works away from home.</li>
        </ul>
      ) : (
        <p id="needs-password">
          Everyone needs a password with at least {p.passwordMin} characters: with your own proxy or your own Jellyfin,
          Loge cannot tell who is at home.
        </p>
      )}
      <p className="muted">
        {p.wizard ? "You set them on this page once setup is done. " : ""}
        {p.home
          ? "Did you open Loge to the internet yourself, with a tunnel or a proxy of your own? Then give everyone a password: visitors may look as if they were at home."
          : ""}
      </p>
    </section>
  );
}

interface Status {
  state: "new" | "restored" | "ready" | "locked" | "gone" | "unknown";
  lock: "open" | "pin" | "password" | "unset" | null;
}

const LOCK = { open: "No PIN", pin: "PIN, at home only", password: "Password, also away from home" } as const;

function Account(p: {
  id: string;
  name: string;
  status: Status | undefined;
  home: boolean;
  tailnet: boolean;
  /** as saved: what the player does until the next Save */
  open: OpenProfiles;
  hidden: boolean;
  pending: boolean;
  pinMin: number;
  passwordMin: number;
}) {
  const qc = useQueryClient();
  const [form, setForm] = useState<"password" | "tv" | "watch" | null>(null);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const st = p.status;
  if (!st || st.state === "new") return <small className="hint">Gets an account with the next Apply.</small>;
  if (st.state === "restored")
    return <small className="hint">Came back from a backup. The next Apply looks for the account in Jellyfin.</small>;
  if (st.state === "gone")
    return <small className="hint">The account was deleted in Jellyfin. The next Apply makes a new one.</small>;
  if (st.state === "unknown") return <small className="hint">Jellyfin does not answer right now.</small>;

  const open = (f: "password" | "tv" | "watch") => {
    setForm(form === f ? null : f);
    setValue("");
    setNote(null);
  };
  const run = async (what: () => Promise<string>) => {
    setBusy(true);
    setNote(null);
    try {
      setNote({ ok: true, text: await what() });
      setForm(null);
      setValue("");
    } catch (e) {
      setNote({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
      await qc.invalidateQueries({ queryKey: ["profiles"] });
    }
  };
  const setPassword = (password: string) =>
    run(async () => {
      const r = await call(api.profiles[":id"].password.$post({ param: { id: p.id }, json: { password } }));
      const text = password ? "Saved. Devices that were signed in may ask again." : "PIN removed.";
      return r.told ? text : `${text} The player did not answer: run Apply so it knows, too.`;
    });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (form === "password") void setPassword(value);
    else
      void run(async () => {
        await call(api.profiles[":id"].tv.$post({ param: { id: p.id }, json: { code: value.replace(/\s/g, "") } }));
        return `Connected. The app signs in as ${p.name} in a moment.`;
      });
  };
  const hasLock = st.lock === "pin" || st.lock === "password";

  return (
    <div className="account">
      <div className="row">
        <small className="hint grow">
          {st.state === "locked"
            ? "Locked after too many wrong tries. A new PIN or password opens it again."
            : st.lock === "unset" || !st.lock
              ? "Needs a password before anyone can sign in."
              : st.lock === "pin" && p.tailnet
                ? "PIN, at home and over Tailscale"
                : LOCK[st.lock]}
        </small>
        <button type="button" aria-expanded={form === "watch"} onClick={() => open("watch")}>
          How {p.name} watches
        </button>
        <button type="button" aria-expanded={form === "password"} onClick={() => open("password")}>
          {p.home ? (hasLock ? "Change PIN" : "Set PIN") : "Set password"}
          <span className="sr-only"> for {p.name}</span>
        </button>
        <button type="button" aria-expanded={form === "tv"} onClick={() => open("tv")}>
          Connect a TV or phone
          <span className="sr-only"> as {p.name}</span>
        </button>
      </div>
      {form === "watch" ? (
        <HowToWatch
          name={p.name}
          lock={st.lock}
          locked={st.state === "locked"}
          home={p.home}
          hidden={p.hidden}
          open={p.open}
          pending={p.pending}
          passwordMin={p.passwordMin}
        />
      ) : null}
      {form === "password" || form === "tv" ? (
        <form onSubmit={submit}>
          <Field
            label={
              form === "tv" ? `Code for ${p.name}` : p.home ? `PIN or password for ${p.name}` : `Password for ${p.name}`
            }
            hint={
              form === "tv"
                ? `Choose Quick Connect in the Jellyfin app. It shows six digits.${st.lock === "password" || !p.home ? "" : " Without a real password this profile works on it at home only."}`
                : p.home
                  ? `From ${p.pinMin} characters at home, from ${p.passwordMin} also away.`
                  : `At least ${p.passwordMin} characters.`
            }
          >
            <Text
              value={value}
              onChange={setValue}
              type={form === "tv" ? "text" : "password"}
              autoComplete={form === "tv" ? "one-time-code" : "new-password"}
            />
          </Field>
          <div className="row">
            <button type="submit" className="primary" disabled={busy || !value.trim()}>
              {form === "tv" ? "Connect" : "Set"}
            </button>
            {form === "password" && p.home && hasLock ? (
              <button type="button" disabled={busy} onClick={() => void setPassword("")}>
                Remove
              </button>
            ) : null}
            <button type="button" disabled={busy} onClick={() => setForm(null)}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}
      {note ? <Notice kind={note.ok ? "ok" : "error"}>{note.text}</Notice> : null}
    </div>
  );
}
