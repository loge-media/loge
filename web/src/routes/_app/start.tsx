// What Loge is for: the kinds of content (films, series, anime, audiobooks…), then for video how to get it (streaming,
// downloads or both), the quality and the extras that make sense with that. The later steps follow from this page.
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import {
  type ContentId,
  META,
  type Mode,
  PLUGIN_IDS,
  type PluginId,
  unavailable,
} from "../../../../src/plugins/meta.ts";
import { api, call, errText } from "../../lib/api.ts";
import { desktop } from "../../lib/edition.ts";
import { Choice, Notice } from "../../ui/form.tsx";
import { NetworkNote } from "../../ui/network.tsx";
import { PageHead, Saved, usePage } from "../../ui/page.tsx";
import { Term } from "../../ui/term.tsx";

export const Route = createFileRoute("/_app/start")({ component: StartPage });

type Quality = "4k" | "balanced-1080p" | "compatible";
type Kind = ContentId | "audiobooks" | "music" | "tv";

const KINDS: { id: Kind; title: string; hint: string; soon?: boolean }[] = [
  { id: "movies", title: "Films", hint: "in Jellyfin, on every TV and phone" },
  { id: "series", title: "Series", hint: "new episodes arrive by themselves" },
  { id: "anime", title: "Anime", hint: "series and films, with anime sources" },
  { id: "audiobooks", title: "Audiobooks and podcasts", hint: "Audiobookshelf, with apps for phones" },
  { id: "music", title: "Music", hint: "coming in a later version", soon: true },
  { id: "tv", title: "Live TV", hint: "coming in a later version", soon: true },
];

/** Loge Desktop streams films and series; nothing is downloaded or served to other devices. */
const SHOWN = desktop
  ? KINDS.filter((k) => ["movies", "series", "anime"].includes(k.id)).map((k) =>
      k.id === "anime" ? k : { ...k, hint: "in Loge's player, right away" },
    )
  : KINDS;

/** Extras for video (Audiobooks is a kind of content here, not an extra). */
const EXTRAS = PLUGIN_IDS.filter((id) => META[id].kind === "optional" && id !== "audiobooks");

/** core + what the mode brings (only with video) + the extras possible with this mode and content + audiobooks */
function pluginsFor(mode: Mode, content: ContentId[], extras: PluginId[], books: boolean): PluginId[] {
  const video = content.length > 0;
  const base: PluginId[] = [
    "core",
    ...(video && mode !== "streaming" ? (["downloads"] as const) : []),
    ...(video && mode !== "download" ? (["streaming"] as const) : []),
  ];
  return [
    ...base,
    ...EXTRAS.filter((id) => extras.includes(id) && !unavailable(id, base, mode, content)),
    ...(books ? (["audiobooks"] as const) : []),
  ];
}

function StartPage() {
  const page = usePage("/start");
  const c = page.cfg.config;
  // The extras marked defaultOn are ticked until this page is saved once. An installation from before the panel kept
  // note of that, or with a loge.yaml written by hand, counts as saved: `plugins: [core]` there is somebody's choice.
  const chosen = page.chose("plugins") || (c.plugins?.length ?? 0) > 1;
  const [content, setContent] = useState<ContentId[]>(c.content ?? ["movies", "series"]);
  const [books, setBooks] = useState(!!c.plugins?.includes("audiobooks"));
  // No way of watching is picked for the user: two of the three need a paid debrid account, and that is theirs to
  // decide. On the first run the choice is open until they make it; afterwards it is what they saved.
  const [mode, setMode] = useState<Mode | undefined>(
    page.wizard && !desktop && !page.chose("mode") ? undefined : (c.mode ?? "hybrid"),
  );
  const [extras, setExtras] = useState<PluginId[]>(
    chosen ? EXTRAS.filter((id) => c.plugins?.includes(id)) : EXTRAS.filter((id) => META[id].defaultOn),
  );
  const [quality, setQuality] = useState<Quality>(c.presets?.quality ?? "balanced-1080p");
  const [err, setErr] = useState("");
  const video = content.length > 0;
  const base = mode ? pluginsFor(mode, content, [], false) : [];
  const unanswered = video && !mode;

  const has = (k: Kind) => (k === "audiobooks" ? books : content.includes(k as ContentId));
  const flip = (k: Kind) => {
    if (k === "audiobooks") setBooks(!books);
    else if (k === "movies" || k === "series" || k === "anime")
      setContent(content.includes(k) ? content.filter((x) => x !== k) : [...content, k]);
  };

  const save = async () => {
    setErr("");
    // without films or series the way of watching does not matter: the schema's default stands, and the question
    // stays unanswered for the day films are added
    const m: Mode = mode ?? c.mode ?? "hybrid";
    try {
      await call(
        api.config.$put({
          json: {
            content,
            // fixed in Loge Desktop, whose panel does not take them
            ...(desktop ? {} : { ...(mode ? { mode } : {}), plugins: pluginsFor(m, content, extras, books) }),
            presets: {
              language: c.presets?.language ?? { require: [], prefer: ["original", "en"] },
              quality,
            },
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
      <PageHead title={desktop ? "What do you want to watch?" : "What do you want to use Loge for?"}>
        {desktop
          ? "Everything streams to this computer; nothing is downloaded or stored."
          : "Pick everything you want. Loge only sets up what is needed for it."}
      </PageHead>
      <Saved show={page.saved} />
      <div className="tiles" id="kinds">
        {SHOWN.map((k) => (
          <label key={k.id} className={`tile${has(k.id) ? " on" : ""}${k.soon ? " off" : ""}`}>
            <input
              type="checkbox"
              id={`kind-${k.id}`}
              checked={has(k.id)}
              disabled={k.soon}
              onChange={() => flip(k.id)}
            />
            <b>{k.title}</b>
            <small>{k.hint}</small>
          </label>
        ))}
      </div>
      {!video && !books ? <Notice kind="warn">Pick at least one thing.</Notice> : null}

      {video ? (
        <>
          {desktop ? null : (
            <section className="card">
              <h2 id="mode-q">How do you want to watch?</h2>
              <Choice
                name="mode"
                labelledBy="mode-q"
                describedBy={unanswered ? "mode-unanswered" : undefined}
                value={mode}
                onChange={setMode}
                options={[
                  {
                    value: "hybrid",
                    label: "Stream, and keep what you like",
                    hint: (
                      <>
                        everything plays right away, what you keep is downloaded to your storage; needs a debrid account
                        <Term id="debrid" /> (a few euros a month). No account? Pick Download only.
                      </>
                    ),
                  },
                  {
                    value: "streaming",
                    label: "Stream only",
                    hint: (
                      <>
                        plays right away, nothing is stored; needs a debrid account
                        <Term id="debrid" /> (a few euros a month)
                      </>
                    ),
                  },
                  {
                    value: "download",
                    label: "Download only",
                    hint: "the classic way: request, download, keep; works without any account. Also right if you only want to watch films you already have",
                  },
                ]}
              />
            </section>
          )}
          <section className="card">
            <h2>Quality</h2>
            <Choice
              name="quality"
              value={quality}
              onChange={setQuality}
              options={[
                { value: "balanced-1080p", label: "1080p, sensible sizes", hint: "good for most TVs and connections" },
                {
                  value: "4k",
                  label: "4K preferred",
                  hint: "HDR/Dolby Vision when available, big files; 1080p while there is no 4K",
                },
                {
                  value: "compatible",
                  label: "Compatible",
                  hint: (
                    <>
                      H.264 first, no 4K: plays everywhere without transcoding
                      <Term id="transcoding" />
                    </>
                  ),
                },
              ]}
            />
          </section>
          {mode && !desktop ? (
            <section className="card">
              <h2>Extras</h2>
              <div className="plugins">
                {EXTRAS.map((id) => {
                  const why = unavailable(id, base, mode, content);
                  if (why) return null;
                  const on = extras.includes(id);
                  return (
                    <label key={id} className="check plugin">
                      <input
                        type="checkbox"
                        id={`plugin-${id}`}
                        checked={on}
                        onChange={() => setExtras(on ? extras.filter((x) => x !== id) : [...extras, id])}
                      />
                      <span>
                        <b>{META[id].title}</b>
                        <small>{META[id].summary}</small>
                      </span>
                    </label>
                  );
                })}
              </div>
            </section>
          ) : null}
        </>
      ) : null}

      <NetworkNote />
      {err ? <Notice kind="error">{err}</Notice> : null}
      <div className="actions">
        <button type="button" id="save" className="primary" onClick={save} disabled={(!video && !books) || unanswered}>
          {page.saveLabel}
        </button>
      </div>
      {unanswered ? (
        <small className="hint end" id="mode-unanswered">
          Pick how you want to watch first.
        </small>
      ) : null}
    </>
  );
}
