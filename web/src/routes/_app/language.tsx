// Language and region: which audio languages to prefer (an ordered list), whether other languages are hidden, and the
// metadata language, country and time zone as dropdowns (names from the browser's Intl, values as the services want them).
import { createFileRoute } from "@tanstack/react-router";
import { useMemo, useRef, useState } from "react";
import { api, type ConfigPatch, call, errText } from "../../lib/api.ts";
import { watchesVideo } from "../../lib/steps.ts";
import { Field, Notice } from "../../ui/form.tsx";
import { Icon } from "../../ui/icon.tsx";
import { PageHead, Saved, usePage } from "../../ui/page.tsx";

export const Route = createFileRoute("/_app/language")({ component: LanguagePage });

type Lang = NonNullable<NonNullable<ConfigPatch["presets"]>["language"]>["prefer"] extends (infer L)[] | undefined
  ? L
  : never;
const AUDIO: Lang[] = ["original", "en", "de", "fr", "it", "es", "nl", "pl", "pt", "ja", "ko", "zh"];

const COUNTRIES =
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW".split(
    " ",
  );
const META_LANGS =
  "ar bg ca cs da de el en es et fa fi fr he hi hr hu id is it ja ko lt lv ms nl no pl pt ro ru sk sl sr sv th tr uk vi zh".split(
    " ",
  );

const langNames = new Intl.DisplayNames(["en"], { type: "language" });
const regionNames = new Intl.DisplayNames(["en"], { type: "region" });
const langLabel = (l: Lang) => (l === "original" ? "Original language" : (langNames.of(l) ?? l));

/** This browser's language, country and time zone: what the first run fills in (all can be changed). */
function fromBrowser() {
  const main = navigator.language || "en-US";
  // "de" alone names no country: take it from a longer tag of the same language ("de-CH"), never from another one
  const tag = navigator.languages?.find((l) => l.includes("-") && l.split("-")[0] === main.split("-")[0]) ?? main;
  let language = "en";
  let country = "US";
  try {
    const l = new Intl.Locale(main).maximize();
    language = l.language;
    country = new Intl.Locale(tag).maximize().region ?? l.region ?? country;
  } catch {}
  if (!COUNTRIES.includes(country)) country = "US";
  let zone = "Etc/UTC";
  try {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone || zone;
  } catch {}
  return { language, country, zone };
}

/** "Europe/Zurich" → { group: "Europe", label: "Zurich (GMT+1)" }, grouped by the part before the first slash */
function timeZones(current: string): [string, { value: string; label: string }[]][] {
  const known: string[] =
    (Intl as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  const all = [...new Set([current, ...known])];
  const offset = (tz: string) => {
    try {
      return (
        new Intl.DateTimeFormat("en", { timeZone: tz, timeZoneName: "shortOffset" })
          .formatToParts(new Date())
          .find((p) => p.type === "timeZoneName")?.value ?? ""
      );
    } catch {
      return "";
    }
  };
  const groups = new Map<string, { value: string; label: string }[]>();
  for (const tz of all.includes("Etc/UTC") ? all : ["Etc/UTC", ...all]) {
    const [group = "Other", ...rest] = tz.split("/");
    const name = rest.length ? rest.join(" / ").replaceAll("_", " ") : group;
    const g = rest.length ? group : "Other";
    groups.set(g, [...(groups.get(g) ?? []), { value: tz, label: `${name} (${offset(tz)})` }]);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function LanguagePage() {
  const page = usePage("/language");
  const c = page.cfg.config;
  const video = watchesVideo(c);
  // Until this page is saved the region is the schema's default (English, US, UTC): fill in the browser's instead, and
  // its language among the audio languages.
  const fresh = page.wizard && !page.chose("locale");
  const browser = fromBrowser();
  const mine = AUDIO.find((l) => l !== "original" && l !== "en" && l === browser.language);
  const [prefer, setPrefer] = useState<Lang[]>(() => {
    const saved = (c.presets?.language.prefer ?? ["original", "en"]).filter((l): l is Lang => l !== "unknown");
    return fresh && mine && !saved.includes(mine) ? [...saved.slice(0, 1), mine, ...saved.slice(1)] : saved;
  });
  /** picked in "Add a language" and not in the list yet: with the arrow keys a select passes every option on the way */
  const [adding, setAdding] = useState<Lang | "">("");
  const addBox = useRef<HTMLSelectElement>(null);
  const withAdding = adding ? [...prefer, adding] : prefer;
  const req = c.presets?.language.require ?? [];
  const [strict, setStrict] = useState(req.length > 0);
  const [unlabelled, setUnlabelled] = useState(req.length === 0 || req.includes("unknown"));
  const [tz, setTz] = useState((fresh ? undefined : c.timezone) ?? browser.zone);
  const [lang, setLang] = useState((fresh ? undefined : c.locale?.language) ?? browser.language);
  const [country, setCountry] = useState((fresh ? undefined : c.locale?.country) ?? browser.country);
  const [err, setErr] = useState("");

  // biome-ignore lint/correctness/useExhaustiveDependencies: built once; the saved zone is in it from the start
  const zones = useMemo(() => timeZones(tz), []);
  const countries = useMemo(
    () =>
      COUNTRIES.map((code) => ({ code, name: regionNames.of(code) ?? code })).sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    [],
  );
  const metaLangs = useMemo(
    () =>
      [...new Set([...META_LANGS, lang])]
        .map((code) => ({ code, name: langNames.of(code) ?? code }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [lang],
  );
  const addable = AUDIO.filter((l) => !prefer.includes(l));
  const move = (i: number, d: -1 | 1) => {
    const n = [...prefer];
    const [x] = n.splice(i, 1);
    if (x) n.splice(i + d, 0, x);
    setPrefer(n);
  };

  const add = () => {
    setPrefer(withAdding);
    setAdding("");
    addBox.current?.focus();
  };

  const save = async () => {
    setErr("");
    // a language picked and not added is one the user wants, too
    const prefer = withAdding;
    setPrefer(prefer);
    setAdding("");
    const require: Lang[] = strict
      ? [...prefer.filter((l) => l !== "original"), ...(unlabelled ? (["unknown"] as Lang[]) : [])]
      : [];
    try {
      await call(
        api.config.$put({
          json: {
            presets: { language: { require, prefer }, quality: c.presets?.quality ?? "balanced-1080p" },
            timezone: tz,
            locale: { language: lang.toLowerCase(), country: country.toUpperCase() },
            step: page.next,
          },
        }),
      );
      await page.onSaved();
    } catch (e) {
      setErr(errText(e));
    }
  };

  return (
    <>
      <PageHead title="Language and region">What you hear, and what titles and descriptions are written in.</PageHead>
      <Saved show={page.saved} />

      {video ? (
        <section className="card">
          <h2>Audio</h2>
          <p className="muted">The languages you want to hear, the first one most. Loge prefers releases in them.</p>
          <ol className="ranked" id="prefer">
            {prefer.map((l, i) => (
              <li key={l}>
                <span className="muted">{i + 1}.</span>
                <span className="grow">{langLabel(l)}</span>
                <button
                  type="button"
                  className="square"
                  aria-label={`Move ${langLabel(l)} up`}
                  disabled={i === 0}
                  onClick={() => move(i, -1)}
                >
                  <Icon name="up" />
                </button>
                <button
                  type="button"
                  className="square"
                  aria-label={`Move ${langLabel(l)} down`}
                  disabled={i === prefer.length - 1}
                  onClick={() => move(i, 1)}
                >
                  <Icon name="down" />
                </button>
                <button
                  type="button"
                  className="square"
                  aria-label={`Remove ${langLabel(l)}`}
                  disabled={prefer.length === 1}
                  onClick={() => setPrefer(prefer.filter((x) => x !== l))}
                >
                  <Icon name="cross" />
                </button>
              </li>
            ))}
          </ol>
          {addable.length ? (
            <div className="row">
              <select
                id="addlang"
                ref={addBox}
                aria-label="Add a language"
                value={adding}
                onChange={(e) => setAdding(e.target.value as Lang | "")}
              >
                <option value="">Add a language…</option>
                {addable.map((l) => (
                  <option key={l} value={l}>
                    {langLabel(l)}
                  </option>
                ))}
              </select>
              <button type="button" id="addlang-add" onClick={add} disabled={!adding}>
                Add
              </button>
            </div>
          ) : null}
          <label className="check">
            <input type="checkbox" id="strict" checked={strict} onChange={(e) => setStrict(e.target.checked)} />
            Hide streams in other languages
          </label>
          {strict ? (
            <label className="check sub">
              <input
                type="checkbox"
                id="unlabelled"
                checked={unlabelled}
                onChange={(e) => setUnlabelled(e.target.checked)}
              />
              but keep streams without a language label (many good ones have none)
            </label>
          ) : null}
        </section>
      ) : null}

      <section className="card">
        <h2>Region</h2>
        {fresh ? (
          <p className="muted" id="from-browser">
            Filled in from this browser. Change what does not fit where you watch.
          </p>
        ) : null}
        <div className="grid3">
          <Field label="Language of titles and descriptions">
            <select id="lang" value={lang} onChange={(e) => setLang(e.target.value)}>
              {metaLangs.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Country" hint="For ratings and where films are available.">
            <select id="country" value={country} onChange={(e) => setCountry(e.target.value)}>
              {countries.map((x) => (
                <option key={x.code} value={x.code}>
                  {x.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Time zone">
            <select id="tz" value={tz} onChange={(e) => setTz(e.target.value)}>
              {zones.map(([group, list]) => (
                <optgroup key={group} label={group}>
                  {list.map((z) => (
                    <option key={z.value} value={z.value}>
                      {z.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </Field>
        </div>
      </section>
      {err ? <Notice kind="error">{err}</Notice> : null}
      <div className="actions">
        <button type="button" id="save" className="primary" onClick={save} disabled={video && !prefer.length}>
          {page.saveLabel}
        </button>
      </div>
    </>
  );
}
