import { Menu } from "@base-ui/react/menu";
import { Captions, Check, ChevronDown, type LucideIcon, Volume2 } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useState } from "react";
import type { Version } from "../../../../src/player/contracts.ts";
import { useT } from "../../i18n/index.ts";
import type { Translator } from "../../i18n/translate.ts";
import { languageName } from "../../lib/format.ts";
import { isBack } from "../player/remote.ts";
import {
  offerAudio,
  offerSubtitles,
  type Ranking,
  type StartInput,
  type SubtitleOption,
  sourceOf,
  type TitleChoice,
  withSubtitle,
} from "../player/start-tracks.ts";
import { versionShort } from "./labels.ts";

/** What "Play" starts with: the audio and the subtitles, each a menu when there is something to choose. */
export function TrackPicker({
  series,
  version,
  versions,
  input,
  ranking,
  onAudio,
  onChoice,
}: {
  series: boolean;
  version: Version;
  versions: readonly Version[];
  input: StartInput;
  ranking: Ranking;
  onAudio: (language: string) => void;
  onChoice: (choice: TitleChoice) => void;
}) {
  const tr = useT();
  const { t } = tr;
  const audio = offerAudio(version, versions, input, ranking);
  const subtitles = offerSubtitles(version, input);
  const scope = t(series ? "tracks.forSeries" : "tracks.forFilm");
  const nobody = sourceOf(version) === "nobody";

  const on = subtitles.current === "auto" ? null : subtitles.current;

  const pickSubtitle = (value: string) => {
    const { subtitle: _, ...rest } = input.choice;
    if (value === AUTO) return onChoice(rest);
    const wish = value === NONE ? null : (subtitles.options.find((o) => optionKey(o) === value) ?? null);
    // What the rules lead to anyway needs no note.
    const usual = subtitles.known ? offerSubtitles(version, { ...input, choice: rest }).current : "auto";
    onChoice(withSubtitle(input.choice, wish, usual === "auto" ? undefined : usual));
  };

  return (
    <>
      <PickMenu
        icon={Volume2}
        caption={t(nobody && audio.current ? "tracks.audioWish" : "player.audio")}
        shown={
          audio.current
            ? languageName(audio.current, tr.lang)
            : t(audio.source === "tracks" ? "track.unknown" : "tracks.asInFile")
        }
        value={audio.current ?? ""}
        onPick={onAudio}
        scope={scope}
        fixed={audio.elsewhere.length === 0 && audio.here.filter((l) => l !== audio.current).length === 0}
      >
        {audio.here.length > 0 && (
          <Menu.Group>
            {audio.source !== "tracks" && (
              <Heading>{t(audio.source === "name" ? "tracks.byName" : "tracks.ifThere")}</Heading>
            )}
            {audio.here.map((l) => (
              <Option
                key={l}
                value={l}
                hint={l === input.originalLanguage ? t("user.audioOriginal") : undefined}
                label={languageName(l, tr.lang)}
              />
            ))}
          </Menu.Group>
        )}
        {audio.elsewhere.length > 0 && (
          <Menu.Group>
            <Heading>{t("tracks.otherVersion")}</Heading>
            {audio.elsewhere.map((x) => (
              <Option
                key={x.language}
                value={x.language}
                hint={versionShort(x.version, tr)}
                label={languageName(x.language, tr.lang)}
              />
            ))}
          </Menu.Group>
        )}
      </PickMenu>
      <PickMenu
        icon={Captions}
        caption={t(
          !subtitles.known && on
            ? "tracks.subtitlesWish"
            : on?.isForced
              ? "tracks.subtitlesForced"
              : "player.subtitles",
        )}
        shown={
          subtitles.current === "auto"
            ? t("tracks.auto")
            : on
              ? trackLanguage(on, tr)
              : t(subtitles.options.length ? "player.subtitlesOff" : "tracks.none")
        }
        value={subtitles.current === "auto" ? AUTO : subtitles.current === null ? NONE : optionKey(subtitles.current)}
        onPick={pickSubtitle}
        scope={scope}
        fixed={subtitles.known && subtitles.options.length === 0}
      >
        {!subtitles.known && <Option value={AUTO} label={t("tracks.auto")} />}
        <Option value={NONE} label={t("player.subtitlesOff")} />
        {subtitles.options.length > 0 && (
          <Menu.Group>
            {!subtitles.known && <Heading>{t("tracks.ifThere")}</Heading>}
            {subtitles.options.map((o) => (
              <Option
                key={optionKey(o)}
                value={optionKey(o)}
                label={subtitleName(o, tr)}
                hint={
                  [o.isForced && t("tracks.forcedHint"), o.burnIn && t("player.burnIn")].filter(Boolean).join(" · ") ||
                  undefined
                }
              />
            ))}
          </Menu.Group>
        )}
      </PickMenu>
    </>
  );
}

const AUTO = "auto";
const NONE = "none";
const optionKey = (o: Pick<SubtitleOption, "language" | "isForced">) => `${o.language ?? "?"}${o.isForced ? "!" : ""}`;
const trackLanguage = (s: Pick<SubtitleOption, "language">, { t, lang }: Translator): string =>
  s.language ? languageName(s.language, lang) : t("track.unknown");

function subtitleName(s: Pick<SubtitleOption, "language" | "isForced">, tr: Translator): string {
  const language = trackLanguage(s, tr);
  return s.isForced ? tr.t("tracks.forced", { language }) : language;
}

function PickMenu({
  icon: Icon,
  caption,
  shown,
  value,
  onPick,
  scope,
  fixed,
  children,
}: {
  icon: LucideIcon;
  caption: string;
  shown: string;
  value: string;
  onPick: (value: string) => void;
  scope: string;
  /** nothing to choose from: only says what it is */
  fixed: boolean;
  children: ReactNode;
}) {
  const id = useId();
  const label = (
    <>
      <Icon aria-hidden="true" strokeWidth={1.8} />
      <span className="lg-btn-label min-w-0">
        <span className="truncate">{shown}</span>
        <small className="truncate">{caption}</small>
      </span>
    </>
  );
  // Once a menu it stays one, or the focus would be lost when the server has found only one language.
  const [menu, setMenu] = useState(!fixed);
  if (!fixed && !menu) setMenu(true);
  if (!menu) return <p className="lg-btn lg-pick lg-pick-fixed">{label}</p>;
  return (
    <Menu.Root>
      <Menu.Trigger className="lg-btn lg-btn-glass lg-glass lg-pick" aria-label={`${caption}: ${shown}`}>
        {label}
        <ChevronDown aria-hidden="true" className="size-4" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={8} align="start" className="z-(--lg-z-overlay) outline-none">
          <Menu.Popup
            aria-describedby={id}
            onKeyDown={closeOnBack}
            className="lg-menu lg-popover max-h-[min(60vh,var(--available-height))] w-[min(320px,92vw)] overflow-y-auto"
          >
            <Menu.RadioGroup value={value} onValueChange={(v) => onPick(String(v))}>
              {children}
            </Menu.RadioGroup>
            <p
              id={id}
              aria-hidden="true"
              className="mx-1.5 mt-1 border-t border-line px-1.5 pt-2 pb-1 text-xs text-ink-3"
            >
              {scope}
            </p>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** Back on a television's remote closes the menu, as Esc does, and stays on the page. */
function closeOnBack(e: KeyboardEvent<HTMLElement>) {
  if (!isBack(e.nativeEvent)) return;
  e.preventDefault();
  e.stopPropagation();
  e.currentTarget.dispatchEvent(
    new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  );
}

function Heading({ children }: { children: string }) {
  return (
    <Menu.GroupLabel className="px-3 pt-2 pb-1 font-mono text-2xs font-medium tracking-eyebrow text-ink-3 uppercase">
      {children}
    </Menu.GroupLabel>
  );
}

function Option({ value, label, hint }: { value: string; label: string; hint?: string | undefined }) {
  return (
    <Menu.RadioItem value={value} closeOnClick className="lg-menu-item h-auto min-h-12 py-2">
      <span className="w-4 shrink-0">
        <Menu.RadioItemIndicator>
          <Check aria-hidden="true" className="size-4" />
        </Menu.RadioItemIndicator>
      </span>
      <span className="min-w-0">
        <span className="block truncate">{label}</span>
        {hint && <span className="block truncate text-xs font-normal text-ink-3">{hint}</span>}
      </span>
    </Menu.RadioItem>
  );
}
