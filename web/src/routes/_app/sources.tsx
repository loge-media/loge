// Sources: where films and series come from. One question (a debrid account? "Set one up" leads through it), then Loge picks the indexers and stream
// add-ons that fit this server (src/sources.ts: catalog metadata and the user's settings only; Loge names none). "Choose
// yourself" opens the lists: Prowlarr's and AIOStreams' catalogs, private trackers by name, a preset to import.
// In the wizard Sources is also where they are applied: after saving, the same page runs Apply (once for these settings,
// see RunPanel's autostart), shows how it goes, and offers to try again or to change the sources.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import type { InferResponseType } from "hono/client";
import { useEffect, useState } from "react";
import { DEBRID_SERVICES, type DebridService } from "../../../../src/debridServices.ts";
import { addonFits, langName, pickAddons, sourceLanguages } from "../../../../src/sources.ts";
import { api, type ConfigPatch, call, errText } from "../../lib/api.ts";
import { desktop } from "../../lib/edition.ts";
import { picksIndexers } from "../../lib/steps.ts";
import { Choice, Field, Notice, Spinner, Text } from "../../ui/form.tsx";
import { Icon } from "../../ui/icon.tsx";
import { PageHead, Saved, usePage } from "../../ui/page.tsx";
import { RunPanel } from "../../ui/run.tsx";
import { Term } from "../../ui/term.tsx";

export const Route = createFileRoute("/_app/sources")({ component: SourcesPage });

const KEY_KEPT = desktop
  ? "It stays on this computer, in a file only you can read."
  : "Kept only on this server; the panel never shows it again.";

type Picked = Record<string, Record<string, unknown>>;
type Sources = NonNullable<ConfigPatch["sources"]>;
type IndexerIn = NonNullable<Sources["indexers"]>[number];
type AddonIn = NonNullable<Sources["streamAddons"]>[number];
type IndexerDef = InferResponseType<typeof api.catalog.indexers.$get, 200>[number];

const fromIndexers = (l: IndexerIn[]): Picked =>
  Object.fromEntries(l.map((x) => (typeof x === "string" ? [x, {}] : [x.name, { ...(x.fields ?? {}) }])));
const fromAddons = (l: AddonIn[]): Picked =>
  Object.fromEntries(l.map((x) => (typeof x === "string" ? [x, {}] : [x.type, { ...(x.options ?? {}) }])));
const clean = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== "" && v !== undefined));
const plain = (html: string, n: number) => html.replace(/<[^>]+>/g, "").slice(0, n);
const sameKeys = (a: Picked, names: string[]) => Object.keys(a).length === names.length && names.every((n) => n in a);
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const list = (parts: string[]) =>
  parts.length < 2 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

function SourcesPage() {
  const page = usePage("/sources");
  const qc = useQueryClient();
  const nav = useNavigate();
  // the wizard's checkpoint "/apply": the sources are saved and being applied (also after a reload)
  const [phase, setPhase] = useState<"pick" | "apply">(page.wizard && page.cfg.step === "/apply" ? "apply" : "pick");
  const c = page.cfg.config;
  const downloads = !!c.plugins?.includes("downloads");
  /** false with the user's own Sonarr/Radarr: their indexers are theirs (UX5) */
  const pickIdx = picksIndexers(c);
  const streaming = !!c.plugins?.includes("streaming");
  const anime = !!c.content?.includes("anime");
  // With streaming the first run asks: "No" streams next to nothing, "Yes" needs a key. Downloads work either way.
  // "new": no account yet, the page leads through getting one.
  // "own": no source at all, only the files the user puts into the library folders. Not with streaming, which would be on
  // with nothing to stream: there the page offers to switch to downloads only first.
  const canOwn = pickIdx && !streaming;
  const nothingSaved = !c.sources?.debrid && !c.sources?.indexers?.length;
  const [hasDebrid, setHasDebrid] = useState<"yes" | "new" | "no" | "own" | undefined>(
    c.sources?.debrid
      ? "yes"
      : page.wizard && streaming && !page.chose("sources")
        ? undefined
        : canOwn && nothingSaved && page.chose("sources")
          ? "own"
          : "no",
  );
  const own = hasDebrid === "own";
  const [debrid, setDebrid] = useState(c.sources?.debrid?.provider ?? "");
  const [key, setKey] = useState("");
  const [indexers, setIndexers] = useState<Picked>(fromIndexers(c.sources?.indexers ?? []));
  const [addons, setAddons] = useState<Picked>(fromAddons(c.sources?.streamAddons ?? []));
  /** null until the catalogs are in: then "custom" if the saved lists differ from what Loge would pick */
  const [custom, setCustom] = useState<boolean | null>(null);
  const [q, setQ] = useState("");
  const [tracker, setTracker] = useState("");
  const [allIdx, setAllIdx] = useState(false);
  const [allAdd, setAllAdd] = useState(false);
  const [imp, setImp] = useState("");
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");

  const idx = useQuery({
    queryKey: ["catalog", "indexers"],
    queryFn: () => call(api.catalog.indexers.$get()),
    enabled: pickIdx,
  });
  const aio = useQuery({
    queryKey: ["catalog", "addons"],
    queryFn: () => call(api.catalog.addons.$get()),
    enabled: streaming,
  });
  const loaded = (!pickIdx || !!idx.data) && (!streaming || !!aio.data);

  const withDebrid = hasDebrid === "yes" || hasDebrid === "new";
  const provider = withDebrid ? debrid || undefined : undefined;
  // Without streaming there is no AIOStreams to ask: the services rdt-client can download through.
  const providers: DebridService[] = aio.data?.debrid ?? DEBRID_SERVICES;
  const prov = providers.find((x) => x.id === debrid);
  const cat = idx.data ?? [];
  const allAddons = aio.data?.addons ?? [];
  const meta = (a: (typeof allAddons)[number]) => ({
    id: a.id,
    types: a.types,
    services: a.services,
    setup: a.options.length > 0,
    text: `${a.name} ${a.description}`,
  });
  const fits = (a: (typeof allAddons)[number]) => addonFits(meta(a), provider, anime);
  const fitIdx = cat.filter((d) => d.fit).map((d) => d.name);
  const fitAdd = pickAddons(allAddons.filter(fits).map(meta)).map((a) => a.id);

  // Decide once the catalogs are in: nothing saved yet, or exactly Loge's pick → Loge keeps picking.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the catalogs arrive
  useEffect(() => {
    if (!loaded || custom !== null) return;
    const saved = Object.keys(indexers).length + Object.keys(addons).length;
    setCustom(saved > 0 && !(sameKeys(indexers, fitIdx) && sameKeys(addons, fitAdd)));
  }, [loaded]);

  /** What gets saved: Loge's pick, or the lists the user ticked. */
  const pickedIdx: Picked = own
    ? {}
    : custom
      ? indexers
      : Object.fromEntries(fitIdx.map((n) => [n, indexers[n] ?? {}]));
  const pickedAdd: Picked = custom ? addons : Object.fromEntries(fitAdd.map((n) => [n, addons[n] ?? {}]));
  const chooseYourself = () => {
    setIndexers(pickedIdx);
    setAddons(pickedAdd);
    setCustom(true);
  };

  const toggle = (set: React.Dispatch<React.SetStateAction<Picked>>, id: string) =>
    set((x) => {
      const n = { ...x };
      if (id in n) delete n[id];
      else n[id] = {};
      return n;
    });
  const setField = (set: React.Dispatch<React.SetStateAction<Picked>>, id: string, f: string, v: unknown) =>
    set((x) => ({ ...x, [id]: { ...x[id], [f]: v } }));

  const doImport = async (json: { url?: string; text?: string }) => {
    setErr("");
    try {
      const r = await call(api.sources.import.$post({ json }));
      setIndexers((x) => ({ ...(custom ? x : pickedIdx), ...fromIndexers(r.indexers) }));
      setAddons((x) => ({ ...(custom ? x : pickedAdd), ...fromAddons(r.streamAddons) }));
      setCustom(true);
      setNote(`Imported ${r.indexers.length} indexer(s) and ${r.streamAddons.length} add-on(s). Review, then save.`);
    } catch (e) {
      setErr(errText(e));
    }
  };

  const nIdx = pickIdx ? Object.keys(pickedIdx).length : 0;
  const nAdd = streaming ? Object.keys(pickedAdd).length : 0;
  const savedKey = !!page.cfg.secrets.debrid && c.sources?.debrid?.provider === debrid;
  const needKey = withDebrid && (!debrid || (!key && !savedKey));
  // The service is asked whether it accepts the key (typed, or the saved one) before Loge continues.
  const checkKey = `${debrid}\n${key}`;
  const check = useMutation({
    mutationFn: (k: string) =>
      call(
        api.sources.debrid.$post({ json: { provider: debrid, name: prov?.name ?? debrid, ...(key ? { key } : {}) } }),
      ).then((r) => ({ ...r, for: k })),
  });
  const verdict = check.data?.for === checkKey ? check.data : undefined;
  const keyOk = hasDebrid === "no" || own || (!!verdict && verdict.ok !== false);
  const unanswered = hasDebrid === undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: check a saved key once when the page opens
  useEffect(() => {
    if (savedKey && hasDebrid === "yes") check.mutate(checkKey);
  }, []);
  // with the user's own Sonarr and Radarr there may be nothing to pick here, and nothing missing either
  const empty = (pickIdx || streaming) && nIdx + nAdd === 0 && hasDebrid === "no";
  const tooMany = nAdd > 15;

  // Without debrid, streaming has only free direct-link add-ons, which find next to nothing. Offer the way that works.
  const downloadsOnly = async () => {
    if (
      !confirm(
        "Switch to downloads only? Loge then stops streaming. Films and series are downloaded to your storage instead, from public torrent sites over this server's own internet connection (or through a debrid account, if you add one later).",
      )
    )
      return;
    setErr("");
    // from stream only, Prowlarr and the download apps do not exist yet: in the wizard Install creates them first
    const install = page.wizard && !downloads;
    try {
      await call(
        api.config.$put({
          json: {
            mode: "download",
            plugins: (c.plugins ?? ["core"])
              .filter((p) => p !== "streaming" && p !== "favourites")
              .concat(c.plugins?.includes("downloads") ? [] : ["downloads"]),
            ...(install ? { step: "/install" } : {}),
          },
        }),
      );
      await qc.invalidateQueries({ queryKey: ["config"] });
      if (install) return void (await nav({ to: "/install" }));
      setCustom(null);
    } catch (e) {
      setErr(errText(e));
    }
  };

  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (saving) return;
    setSaving(true);
    setErr("");
    try {
      await call(
        api.config.$put({
          json: {
            sources: {
              ...(provider ? { debrid: { provider } } : {}),
              indexers: pickIdx
                ? Object.entries(pickedIdx).map(([name, f]) =>
                    Object.keys(clean(f)).length ? { name, fields: clean(f) } : name,
                  )
                : [],
              streamAddons: streaming
                ? Object.entries(pickedAdd).map(([type, o]) =>
                    Object.keys(clean(o)).length ? { type, options: clean(o) } : type,
                  )
                : [],
            },
            secrets: provider && key ? { debridKey: key } : undefined,
            step: page.wizard ? "/apply" : page.next,
          },
        }),
      );
      if (!page.wizard) return await page.onSaved();
      await qc.invalidateQueries({ queryKey: ["config"] });
      setKey("");
      setPhase("apply");
      scrollTo(0, 0);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const kinds = [
    ...(c.content?.includes("movies") ? ["films"] : []),
    ...(c.content?.includes("series") ? ["series"] : []),
    ...(anime ? ["anime"] : []),
  ].join(" and ");

  const folders = [
    ...(c.content?.includes("movies") ? ["Movies"] : []),
    ...(c.content?.includes("series") || anime ? ["TV"] : []),
  ].join(" and ");

  if (phase === "apply") {
    const saved = c.sources;
    const nothing = canOwn && nothingSaved;
    const into = [
      ...(pickIdx && !nothing ? ["the indexers to Prowlarr"] : []),
      ...(streaming ? ["the stream add-ons to AIOStreams"] : []),
      ...(saved?.debrid ? ["your debrid account to the apps that use it"] : []),
    ];
    return (
      <>
        <PageHead title="Sources">Where your {kinds || "films and series"} come from.</PageHead>
        <section className="card" id="sources-picked">
          <h2>Your sources</h2>
          <ul className="summary">
            {nothing ? <li className="ok">Only your own files for now</li> : null}
            <li className={saved?.debrid ? "ok" : ""}>
              {saved?.debrid
                ? `Debrid: ${providers.find((x) => x.id === saved.debrid?.provider)?.name ?? saved.debrid.provider}`
                : "No debrid account"}
            </li>
            {streaming ? (
              <li className="ok">{count(saved?.streamAddons?.length ?? 0, "stream add-on", "stream add-ons")}</li>
            ) : null}
            {pickIdx && !nothing ? (
              <li className="ok">{count(saved?.indexers?.length ?? 0, "indexer", "indexers")}</li>
            ) : null}
          </ul>
        </section>
        <RunPanel
          embedded
          kind="apply"
          label="Setting them up"
          intro={`${into.length ? `Loge adds ${list(into)}` : "Loge brings the services in line with your choices"}, then checks that every service answers. This takes a minute or two; you can leave this page and come back.`}
          autostart
          skip={desktop ? undefined : {}}
          back={{ label: "Change sources", go: () => setPhase("pick") }}
          next={{ label: "Continue to the final test", go: () => nav({ to: "/test" }) }}
        />
      </>
    );
  }

  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (text: string) => words.every((w) => text.toLowerCase().includes(w));
  const mine = (d: IndexerDef) => d.name in indexers || d.installed;
  const langs = sourceLanguages(c).map(langName).join(", ");
  const shown = [
    ...cat.filter(mine),
    ...(allIdx ? cat : cat.filter((d) => d.fit))
      .filter((d) => !mine(d) && matches(`${d.title} ${d.description} ${d.language}`))
      .slice(0, allIdx ? 60 : undefined),
  ];
  const tw = tracker.toLowerCase().trim();
  const trackers =
    tw.length < 2
      ? []
      : cat.filter((d) => d.privacy !== "public" && !mine(d) && d.title.toLowerCase().includes(tw)).slice(0, 15);
  const addonList = allAddons.filter((a) => a.id in addons || allAdd || fits(a));

  const serviceSelect = (
    <select
      id="debrid"
      value={debrid}
      onChange={(e) => {
        setDebrid(e.target.value);
        // a key belongs to one service: never send it to another
        setKey("");
      }}
    >
      <option value="">Pick a service…</option>
      {providers.map((d) => (
        <option key={d.id} value={d.id}>
          {d.name}
          {d.tested ? " (tested with Loge)" : ""}
        </option>
      ))}
    </select>
  );
  const keyField = (
    <Field
      label={hasDebrid === "new" ? "Paste the key here" : "Access key (API key)"}
      hint={
        savedKey ? (
          "Saved. Leave empty to keep it."
        ) : hasDebrid === "yes" && prov?.keyUrl ? (
          <>
            Find it in your{" "}
            <a href={prov.keyUrl} target="_blank" rel="noreferrer">
              {prov.name} account
            </a>
            . {KEY_KEPT}
          </>
        ) : (
          KEY_KEPT
        )
      }
    >
      <Text id="debridkey" type="password" value={key} onChange={setKey} />
      {check.isPending ? (
        <small className="hint">
          <Spinner /> Asking {prov?.name ?? debrid}…
        </small>
      ) : verdict ? (
        <small className={`hint ${verdict.ok === false ? "bad" : "good"}`} id="keyverdict">
          {verdict.ok === false ? <Icon name="cross" /> : verdict.ok ? <Icon name="check" /> : null} {verdict.detail}
        </small>
      ) : null}
    </Field>
  );

  const savedIdx = new Set(Object.keys(fromIndexers(c.sources?.indexers ?? [])).map((n) => n.toLowerCase()));
  const indexerItem = (d: IndexerDef) => {
    const on = d.name in indexers;
    // one the user put into Prowlarr is shown as such; one unticked here just now can be ticked again
    const theirs = d.installed && !on && !savedIdx.has(d.name.toLowerCase());
    return (
      <li key={d.name} className={on ? "on" : ""}>
        <label className="check">
          <input
            type="checkbox"
            checked={on || theirs}
            disabled={theirs}
            onChange={() => toggle(setIndexers, d.name)}
          />
          <b>{d.title}</b>{" "}
          <small className="muted">
            {d.language ? d.language : ""}
            {d.privacy !== "public" ? ` · ${d.privacy === "private" ? "account needed" : "free account needed"}` : ""}
            {d.protocol !== "torrent" ? ` · ${d.protocol}` : ""}
            {!d.installed
              ? ""
              : on || theirs
                ? " · in Prowlarr"
                : d.byLoge
                  ? " · removed from Prowlarr with the next Apply"
                  : " · stays in Prowlarr, Loge has no record of adding it"}
          </small>
        </label>
        {d.description ? (
          <small className="desc" title={plain(d.description, 1000)}>
            {plain(d.description, 300)}
          </small>
        ) : null}
        {on && d.fields.length ? (
          <div className="grid2">
            {d.fields.map((f) => {
              const v = indexers[d.name]?.[f.name];
              if (f.type === "checkbox")
                return (
                  <label key={f.name} className="check">
                    <input
                      type="checkbox"
                      checked={(v ?? f.value) === true}
                      onChange={(e) => setField(setIndexers, d.name, f.name, e.target.checked)}
                    />{" "}
                    {f.label}
                  </label>
                );
              if (f.options)
                return (
                  <Field key={f.name} label={f.label} hint={plain(f.help, 200)}>
                    <select
                      value={String(v ?? f.value ?? "")}
                      onChange={(e) => setField(setIndexers, d.name, f.name, Number(e.target.value))}
                    >
                      {f.options.map((o) => (
                        <option key={String(o.value)} value={String(o.value)}>
                          {o.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                );
              return (
                <Field key={f.name} label={f.label} hint={plain(f.help, 200)}>
                  <Text
                    type={f.type === "password" ? "password" : "text"}
                    value={String(v ?? "")}
                    placeholder={f.value == null ? "" : String(f.value)}
                    onChange={(x) => setField(setIndexers, d.name, f.name, x)}
                  />
                </Field>
              );
            })}
          </div>
        ) : null}
      </li>
    );
  };

  return (
    <>
      <PageHead title="Sources">Where your {kinds || "films and series"} come from.</PageHead>
      <Saved show={page.saved} />

      <section className="card">
        <h2 id="debridq">{streaming ? "What should Loge stream from?" : "How should Loge download?"}</h2>
        <p className="muted">
          For the best results, use a debrid service
          <Term id="debrid" />: films start in seconds{downloads ? " and downloads finish in minutes" : ""}.
          {streaming ? " Without one, very little plays." : ""} It costs a few euros a month, paid to the service. Loge
          itself is free.
        </p>
        <Choice
          name="hasdebrid"
          labelledBy="debridq"
          value={hasDebrid}
          onChange={setHasDebrid}
          options={[
            { value: "yes", label: "A debrid account I already have" },
            {
              value: "new",
              label: "A new debrid account",
              hint: "Loge shows you how, step by step. You choose and pay for a plan at the service.",
            },
            {
              value: "no",
              label: desktop && page.wizard ? "Nothing yet, I want to look around first" : "No debrid account",
              hint: desktop ? (
                page.wizard ? (
                  "Loge opens, but most films will not play. You can add an account later, under Sources."
                ) : (
                  "Most films do not play without one."
                )
              ) : streaming ? (
                downloads ? (
                  <>
                    streams only from direct-link sources
                    <Term id="directLink" />; downloads use public torrent sites
                    <Term id="torrent" />
                  </>
                ) : (
                  <>
                    streams only from a few direct-link sources
                    <Term id="directLink" />; much will not play
                  </>
                )
              ) : (
                <>
                  downloads use public torrent sites
                  <Term id="torrent" />
                </>
              ),
            },
            ...(canOwn
              ? [
                  {
                    value: "own" as const,
                    label: "Only my own files for now",
                    hint: "Loge downloads nothing. You can add a source later, under Sources.",
                  },
                ]
              : []),
          ]}
        />
        {own ? (
          <Notice>
            <p id="own-files">
              Loge sets up Jellyfin and the library folders. Put your {kinds || "films and series"} into {folders} in
              your media folder. Downloads and requests find nothing until you add a source on this page.
            </p>
          </Notice>
        ) : null}
        {hasDebrid === "no" && streaming && !desktop ? (
          <Notice kind="warn">
            <p>
              Without a debrid account, streaming finds next to nothing: the free direct-link sources are slow, often
              down and mostly empty. Set up a debrid account, or let Loge download instead
              {downloads ? " (requests are downloaded to your storage and play from there)" : ""}.
            </p>
            <button type="button" id="downloadsonly" onClick={downloadsOnly}>
              Switch to downloads only
            </button>
          </Notice>
        ) : null}
        {hasDebrid === "no" && downloads && pickIdx ? (
          <Notice kind="warn">
            <p id="torrentupload">
              Torrents also upload from your connection, and others can see your IP address. A debrid account avoids
              this. Check what is allowed where you live.
            </p>
          </Notice>
        ) : null}
        {hasDebrid === "yes" ? (
          <div className="grid2">
            <Field label="Service">{serviceSelect}</Field>
            {debrid ? keyField : null}
          </div>
        ) : null}
        {hasDebrid === "new" ? (
          // biome-ignore lint/a11y/noRedundantRoles: Safari drops the list from a list without markers
          <ol className="howto" id="debridsteps" role="list">
            <li>
              <Field
                label="Pick a service"
                hint="They all do the same job; prices differ. “Tested with Loge” only means that we have tried it."
              >
                {serviceSelect}
              </Field>
            </li>
            {debrid ? (
              <>
                <li>
                  <b>Create an account and choose a paid plan</b>
                  <p className="muted">
                    A free account or free plan is not enough: Loge needs a paid one to get films.
                  </p>
                  {prov?.signUpUrl ? (
                    <a className="button" id="debridsignup" href={prov.signUpUrl} target="_blank" rel="noreferrer">
                      Open {prov.name}
                    </a>
                  ) : null}
                </li>
                <li>
                  <b>
                    Copy your access key
                    <Term id="accessKey" />
                  </b>
                  <p className="muted">
                    Sign in at {prov?.name ?? debrid} and look for “API key” or “API token” in your account.
                  </p>
                  {prov?.keyUrl ? (
                    <a className="button" id="debridkeypage" href={prov.keyUrl} target="_blank" rel="noreferrer">
                      Open the page with the key
                    </a>
                  ) : null}
                </li>
                <li>{keyField}</li>
              </>
            ) : null}
          </ol>
        ) : null}
      </section>

      <section className="card" hidden={own}>
        <h2>What Loge sets up</h2>
        {(pickIdx && idx.isPending) || (streaming && aio.isPending) ? (
          <p>
            <Spinner /> Looking at what is available…
          </p>
        ) : null}
        {idx.error ? <Notice kind="error">Indexer catalog: {errText(idx.error)}</Notice> : null}
        {aio.error ? <Notice kind="error">Add-on catalog: {errText(aio.error)}</Notice> : null}
        {loaded ? (
          <ul className="summary" id="picked">
            {streaming ? (
              <li className={nAdd ? "ok" : "bad"}>
                <b>
                  {count(nAdd, "stream add-on", "stream add-ons")}
                  <Term id="streamAddon" />
                </b>{" "}
                <span className="muted">
                  {custom
                    ? "picked by you"
                    : provider
                      ? `that fit best: through ${prov?.name ?? provider} first, then direct links`
                      : "that stream as direct links"}
                </span>
              </li>
            ) : null}
            {downloads && !pickIdx ? (
              <li>
                <b>
                  Indexers
                  <Term id="indexer" />
                </b>{" "}
                <span className="muted">your own Sonarr and Radarr keep theirs; Loge adds none</span>
              </li>
            ) : null}
            {pickIdx ? (
              <li className={nIdx ? "ok" : "bad"}>
                <b>
                  {count(nIdx, "indexer", "indexers")}
                  <Term id="indexer" />
                </b>{" "}
                <span className="muted">
                  {custom ? "picked by you" : `public torrent sites for ${kinds || "films and series"} in ${langs}`}
                </span>
              </li>
            ) : null}
          </ul>
        ) : null}
        {loaded && !custom ? (
          <p className="muted">
            {desktop
              ? "Loge picks these from what AIOStreams offers; add-ons that are down are left out."
              : "Loge picks these from the catalogs on this server and leaves out sites that are down."}{" "}
            <button type="button" className="link" id="custom" onClick={chooseYourself}>
              Choose yourself
            </button>
          </p>
        ) : null}
        {custom ? (
          <p className="muted">
            <button type="button" className="link" id="auto" onClick={() => setCustom(false)}>
              Let Loge pick again
            </button>
          </p>
        ) : null}
      </section>

      {custom && !own && pickIdx && idx.data ? (
        <section className="card">
          <h2>
            Indexers <small className="muted">{Object.keys(indexers).length} picked</small>
          </h2>
          <p className="muted" id="idxhint">
            {allIdx
              ? `All ${cat.length} indexers Prowlarr knows, including ones Loge cannot use (usenet) or that need an account.`
              : `The ${fitIdx.length} that fit this server: public torrent sites for ${kinds || "films and series"} in ${langs}.`}
          </p>
          <input
            id="idxsearch"
            aria-label="Search indexers"
            placeholder={allIdx ? `Search ${cat.length} indexers…` : "Filter…"}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <ul className="catalog" id="indexers">
            {shown.map(indexerItem)}
          </ul>
          <p className="muted">
            An indexer you untick is removed from Prowlarr with the next Apply. The ones you added or changed in
            Prowlarr yourself stay.
          </p>
          <button type="button" className="link" id="idxall" onClick={() => setAllIdx(!allIdx)}>
            {allIdx ? "Only the ones that fit" : `Show all ${cat.length}`}
          </button>
          {!allIdx ? (
            <>
              <h3>A tracker you have an account with</h3>
              <input
                id="trackersearch"
                aria-label="Name of the tracker"
                placeholder="Name of the tracker…"
                value={tracker}
                onChange={(e) => setTracker(e.target.value)}
              />
              {trackers.length ? (
                <ul className="catalog" id="trackers">
                  {trackers.map(indexerItem)}
                </ul>
              ) : tw.length >= 2 ? (
                <p className="muted">No tracker by that name in Prowlarr's catalog.</p>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}

      {custom && streaming && aio.data ? (
        <section className="card">
          <h2>
            Stream add-ons <small className="muted">{Object.keys(addons).length} picked</small>
          </h2>
          <p className="muted">At most 15: AIOStreams refuses more, and each one makes every search a little slower.</p>
          <ul className="catalog" id="addons">
            {addonList.map((a) => (
              <li key={a.id} className={a.id in addons ? "on" : ""}>
                <label className="check">
                  <input type="checkbox" checked={a.id in addons} onChange={() => toggle(setAddons, a.id)} />{" "}
                  <b>{a.name}</b>
                </label>
                {a.description ? (
                  <small className="desc" title={plain(a.description, 1000)}>
                    {plain(a.description, 300)}
                  </small>
                ) : null}
                {a.id in addons && a.options.length ? (
                  <div className="grid2">
                    {a.options.map((o) => (
                      <Field key={o.id} label={o.name} hint={plain(o.description, 200)}>
                        <Text
                          type={o.type === "password" ? "password" : "text"}
                          value={String(addons[a.id]?.[o.id] ?? "")}
                          onChange={(v) => setField(setAddons, a.id, o.id, v)}
                        />
                      </Field>
                    ))}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
          <button type="button" className="link" id="addall" onClick={() => setAllAdd(!allAdd)}>
            {allAdd ? "Only the ones that fit" : `Show all ${allAddons.length}`}
          </button>
        </section>
      ) : null}

      <details className="advanced" id="import" hidden={own}>
        <summary>Import a preset (URL or file)</summary>
        <p className="muted">
          A YAML or JSON file with <code>indexers</code> and <code>streamAddons</code> (optionally under{" "}
          <code>sources</code>). Shared by others, never part of Loge.
        </p>
        <div className="row">
          <input
            id="importurl"
            aria-label="Address of the preset"
            placeholder="https://…"
            value={imp}
            onChange={(e) => setImp(e.target.value)}
          />
          <button type="button" onClick={() => doImport({ url: imp })} disabled={!imp}>
            Import URL
          </button>
          <input
            type="file"
            aria-label="Preset file"
            accept=".yaml,.yml,.json,text/*"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void f.text().then((text) => doImport({ text }));
            }}
          />
        </div>
      </details>

      {note ? <Notice>{note}</Notice> : null}
      {empty && loaded ? (
        <Notice kind="warn">
          Nothing to watch from yet: without a debrid account or any source, {streaming ? "streams" : "downloads"} find
          nothing. Pick at least one, or{" "}
          {canOwn
            ? "choose “Only my own files for now” above."
            : downloads && !desktop
              ? "switch to downloads only above if you only want to watch your own files."
              : "let Loge pick again."}
        </Notice>
      ) : null}
      {err ? <Notice kind="error">{err}</Notice> : null}
      <div className="actions">
        <button
          type="button"
          id="save"
          className="primary"
          onClick={keyOk ? save : () => check.mutate(checkKey)}
          disabled={(!loaded && !own) || unanswered || needKey || empty || tooMany || check.isPending || saving}
        >
          {check.isPending ? (
            <>
              <Spinner /> Checking…
            </>
          ) : keyOk || unanswered ? (
            page.wizard ? (
              "Continue and set up"
            ) : (
              page.saveLabel
            )
          ) : (
            "Check key"
          )}
        </button>
      </div>
      {unanswered ? <small className="hint end">Choose one of the answers above first.</small> : null}
      {needKey ? <small className="hint end">Pick a service and enter its access key.</small> : null}
      {tooMany ? <small className="hint end">Pick at most 15 stream add-ons ({nAdd} now).</small> : null}
    </>
  );
}
