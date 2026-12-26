import { Dialog } from "@base-ui/react/dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, X } from "lucide-react";
import { useId, useState } from "react";
import type { DownloadOptions } from "../../../../src/player/contracts.ts";
import { useT } from "../../i18n/index.ts";
import { ApiError, api } from "../../lib/api.ts";
import { errorText } from "../../lib/errors.ts";
import { trackLabel } from "../item/labels.ts";
import { useAudioPreference } from "../player/audio-preference.ts";
import { choiceLabel, inOrder, sizeLabel, usualChoice } from "./labels.ts";
import { saveFile, startDownload } from "./start.ts";
import { type DownloadTarget, useDownloads } from "./store.ts";

/** Size, audio and, if wanted, subtitles of a film to take along. */
export function DownloadDialog() {
  const { t } = useT();
  const target = useDownloads((s) => s.target);
  const ask = useDownloads((s) => s.ask);
  return (
    <Dialog.Root open={target !== null} onOpenChange={(open) => !open && ask(null)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="lg-backdrop" />
        <Dialog.Popup className="lg-dialog lg-popover">
          <header className="flex items-start gap-4 px-6 pt-6 pb-4">
            <div className="min-w-0 flex-1">
              <Dialog.Title className="text-2xl font-bold tracking-tight">{t("download.title")}</Dialog.Title>
              <Dialog.Description className="mt-1 text-md text-ink-2">
                {[target?.title, target?.version].filter(Boolean).join(" · ")}
              </Dialog.Description>
            </div>
            <Dialog.Close className="lg-icon-btn lg-glass -mt-1 -mr-2" aria-label={t("common.close")}>
              <X aria-hidden="true" strokeWidth={1.8} />
            </Dialog.Close>
          </header>
          {target && <Body key={`${target.itemId}-${target.mediaSourceId ?? ""}`} target={target} />}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Body({ target }: { target: DownloadTarget }) {
  const tr = useT();
  const audio = useAudioPreference((s) => s.choice);
  const options = useQuery({
    queryKey: ["download-options", target.itemId, target.mediaSourceId ?? null, audio],
    queryFn: ({ signal }) => api.downloadOptions(target.itemId, target.mediaSourceId, audio, { signal }),
    staleTime: 60_000,
    retry: false,
  });
  if (options.data) return <Choice target={target} options={options.data} />;
  return (
    <div className="border-t border-line-soft px-6 pt-5 pb-7">
      {options.isError ? (
        <Problem text={problemText(options.error, tr)} />
      ) : (
        <p className="text-ink-3" role="status">
          {tr.t("download.looking")}
        </p>
      )}
    </div>
  );
}

function Choice({ target, options }: { target: DownloadTarget; options: DownloadOptions }) {
  const tr = useT();
  const { t } = tr;
  const id = useId();
  const qc = useQueryClient();
  const ask = useDownloads((s) => s.ask);
  const showList = useDownloads((s) => s.showList);
  const [cap, setCap] = useState(() => usualChoice(options.choices)?.maxBitrate);
  const [audio, setAudio] = useState(options.audioIndex ?? defaultTrack(options.audio));
  const [withSubtitles, setWithSubtitles] = useState(false);
  const [subtitle, setSubtitle] = useState(options.suggestedSubtitle ?? options.subtitles[0]?.index ?? -1);
  // The file as it is has all its tracks in it.
  const converts = cap !== null;
  const preference = useAudioPreference((s) => s.choice);
  const start = useMutation({
    mutationFn: () =>
      startDownload({
        itemId: target.itemId,
        mediaSourceId: options.mediaSourceId,
        maxBitrate: cap ?? null,
        ...(options.pending ? { audioLanguage: preference } : {}),
        ...(converts ? { audioIndex: audio, subtitleIndex: withSubtitles ? subtitle : -1, burnIn: withSubtitles } : {}),
      }),
    onSuccess: (d) => {
      void qc.invalidateQueries({ queryKey: ["downloads"] });
      ask(null);
      if (d.state === "ready") saveFile(d);
      else showList(true);
    },
  });

  if (cap === undefined)
    return (
      <div className="border-t border-line-soft px-6 pt-5 pb-7">
        <Problem text={t("error.version-unavailable")} />
      </div>
    );
  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        start.mutate();
      }}
    >
      <div className="grid min-h-0 flex-1 gap-5 overflow-y-auto border-t border-line-soft px-6 py-5">
        {options.pending && <p className="text-md text-ink-2">{t("download.pendingHint")}</p>}
        <fieldset className="-mx-3 grid gap-1">
          <legend className="px-3 pb-1.5 text-sm font-semibold text-ink-2">{t("download.size")}</legend>
          {inOrder(options.choices).map((c) => {
            const label = choiceLabel(c, tr);
            return (
              <label key={String(c.maxBitrate)} className="lg-check-row" htmlFor={`${id}-${c.maxBitrate}`}>
                <input
                  id={`${id}-${c.maxBitrate}`}
                  type="radio"
                  name={`${id}-size`}
                  checked={cap === c.maxBitrate}
                  onChange={() => setCap(c.maxBitrate)}
                />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{label.name}</span>
                  <span className="block text-sm text-ink-3">{label.detail}</span>
                </span>
                <span className="shrink-0 text-md text-ink-2 tabular-nums">{sizeLabel(c, tr)}</span>
              </label>
            );
          })}
        </fieldset>
        {converts && options.audio.length > 1 && (
          <TrackSelect
            id={`${id}-audio`}
            label={t("player.audio")}
            tracks={options.audio}
            value={audio}
            onChange={setAudio}
          />
        )}
        {converts && options.subtitles.length > 0 && (
          <div className="grid gap-2">
            <label className="lg-check-row -mx-3" htmlFor={`${id}-with`}>
              <input
                id={`${id}-with`}
                type="checkbox"
                checked={withSubtitles}
                onChange={(e) => setWithSubtitles(e.target.checked)}
              />
              <span className="font-medium">{t("download.withSubtitles")}</span>
            </label>
            {withSubtitles && (
              <div className="grid gap-2" ref={intoView}>
                <TrackSelect
                  id={`${id}-subtitle`}
                  label={t("player.subtitles")}
                  tracks={options.subtitles}
                  value={subtitle}
                  onChange={setSubtitle}
                />
                <p className="text-sm text-ink-3">
                  {t("download.subtitleHint")}
                  {/* measured: Jellyfin reads the whole source once to get at a text subtitle, before anything starts */}
                  {options.remote &&
                    options.subtitles.find((s) => s.index === subtitle)?.isText &&
                    ` ${t("download.subtitleSlow")}`}
                </p>
              </div>
            )}
          </div>
        )}
        <p className="text-sm text-ink-3">{t(converts ? "download.convertHint" : "download.originalHint")}</p>
      </div>
      <footer className="grid gap-3 border-t border-line-soft px-6 pt-4 pb-6">
        {start.isError && <Problem text={problemText(start.error, tr)} />}
        <div className="flex flex-wrap justify-end gap-2.5">
          <Dialog.Close className="lg-btn lg-btn-sm lg-btn-glass lg-glass">{t("common.cancel")}</Dialog.Close>
          <button type="submit" className="lg-btn lg-btn-sm lg-btn-primary" disabled={start.isPending}>
            {t(
              start.isPending
                ? "download.starting"
                : options.pending
                  ? "download.startLater"
                  : converts
                    ? "download.start"
                    : "download.startOriginal",
            )}
          </button>
        </div>
      </footer>
    </form>
  );
}

/** What opens below the edge of the dialog is brought up. */
const intoView = (el: HTMLElement | null) => el?.scrollIntoView({ block: "nearest" });

const defaultTrack = (tracks: DownloadOptions["audio"]): number | null =>
  (tracks.find((a) => a.isDefault) ?? tracks[0])?.index ?? null;

function TrackSelect({
  id,
  label,
  tracks,
  value,
  onChange,
}: {
  id: string;
  label: string;
  tracks: DownloadOptions["audio"];
  value: number | null;
  onChange: (index: number) => void;
}) {
  const tr = useT();
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-sm font-semibold text-ink-2">
        {label}
      </label>
      <select
        id={id}
        className="lg-field"
        value={value === null ? "" : String(value)}
        onChange={(e) => onChange(Number(e.target.value))}
      >
        {tracks.map((x) => (
          <option key={x.index} value={String(x.index)}>
            {trackLabel(x, tr)}
          </option>
        ))}
      </select>
    </div>
  );
}

/** The sentence for what went wrong; a profile that may not load anything gets its own. */
function problemText(err: unknown, tr: ReturnType<typeof useT>): string {
  if (err instanceof ApiError && err.code === "forbidden" && err.detail === "downloads")
    return tr.t("download.notAllowed");
  return errorText(err, tr);
}

function Problem({ text }: { text: string }) {
  return (
    <p role="alert" className="lg-alert">
      <CircleAlert aria-hidden="true" strokeWidth={1.8} />
      <span>{text}</span>
    </p>
  );
}
