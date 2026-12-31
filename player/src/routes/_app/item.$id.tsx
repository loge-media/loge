import { Menu } from "@base-ui/react/menu";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, Navigate, useRouter } from "@tanstack/react-router";
import { Check, ChevronDown, HardDrive, Heart, Inbox, Play, Star } from "lucide-react";
import { useEffect, useState } from "react";
import type { ItemDetail, Season, Version } from "../../../../src/player/contracts.ts";
import { DownloadButton } from "../../features/downloads/download-button.tsx";
import { useCanDownload } from "../../features/downloads/store.ts";
import { SuggestionRow } from "../../features/home/suggestions.tsx";
import {
  groupVersions,
  namesGroups,
  versionDetail,
  versionLanguagesLine,
  versionShort,
} from "../../features/item/labels.ts";
import { PersonCard } from "../../features/item/person-card.tsx";
import { previewOf } from "../../features/item/preview.ts";
import { PreviewPage } from "../../features/item/preview-page.tsx";
import { itemQuery, similarQuery } from "../../features/item/queries.ts";
import { TITLE_HEAD, TitleName, TitlePicture } from "../../features/item/title-picture.tsx";
import { TrackPicker } from "../../features/item/track-picker.tsx";
import { useStays, useWarmStream } from "../../features/item/use-warm-stream.ts";
import { useCanMark, WatchedButton } from "../../features/item/watched-button.tsx";
import { usePrefer } from "../../features/player/audio-preference.ts";
import { type ChoiceInput, chooseVersion } from "../../features/player/choose-version.ts";
import { languageRank, resolvePrefer, versionLanguages } from "../../features/player/language.ts";
import { timeWhenQuiet } from "../../features/player/measure.ts";
import { probeCaps } from "../../features/player/probe.ts";
import { useCap, useQuality } from "../../features/player/quality.ts";
import {
  afterVersion,
  offerAudio,
  preferFor,
  type TitleChoice,
  withAudio,
} from "../../features/player/start-tracks.ts";
import { setTitleChoice, titleOf, useTitleChoice } from "../../features/player/title-choice.ts";
import { SeasonPicker } from "../../features/requests/request-actions.tsx";
import { BackButton } from "../../features/shell/back-button.tsx";
import { useConfig } from "../../features/shell/config.ts";
import { toast } from "../../features/shell/toast-store.ts";
import { useT } from "../../i18n/index.ts";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { errorText } from "../../lib/errors.ts";
import { formatNumber, languageName } from "../../lib/format.ts";
import { sized } from "../../lib/image.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";
import { useFailure } from "../../lib/use-failure.ts";
import { Failed } from "../../ui/empty-state.tsx";
import { episodeLabel, metaLine, Row, RowSkeleton, WideCard } from "../../ui/media.tsx";

export const Route = createFileRoute("/_app/item/$id")({
  // Not waited for: the page shows what is known already. A link that is pointed at asks too.
  loader: ({ context, params, preload: ahead }) =>
    void context.queryClient.prefetchQuery(itemQuery(params.id, { ahead })),
  component: ItemPage,
});

function ItemPage() {
  const tr = useT();
  const { id } = Route.useParams();
  const item = useQuery(itemQuery(id));
  const failure = useFailure(id, item, () => item.refetch({ cancelRefetch: false }));
  const preview = previewOf(id);
  const shown = item.data ?? preview;
  useDocumentTitle(item.data?.name ?? tr.t("action.details"));

  return (
    <div className="relative isolate">
      {(item.data || failure.error === null) && (
        <TitlePicture backdrop={shown?.backdrop ?? null} poster={shown?.poster ?? null} />
      )}
      {/* Stays when the details come: a transition ends with an element it was shown (page-transition.ts). */}
      <div data-title-text>
        <BackButton />
        {item.data ? (
          <>
            {item.data.id !== id && <Navigate to="/item/$id" params={{ id: item.data.id }} replace />}
            {/* Key: a different title gets fresh state (version choice). */}
            <Detail key={item.data.id} item={item.data} />
          </>
        ) : failure.error !== null ? (
          <div className="pt-[calc(160px+var(--lg-topbar-inset))] pr-(--lg-gutter-r) pl-(--lg-gutter-l) text-ink-3">
            <Failed onRetry={failure.retry}>{errorText(failure.error, tr)}</Failed>
          </div>
        ) : (
          <PreviewPage preview={preview} />
        )}
      </div>
    </div>
  );
}

const NO_CHOICE: TitleChoice = {};

/** Stands in until the episode a series starts is known. */
const UNKNOWN: Version = {
  id: "",
  origin: "stream",
  name: null,
  height: null,
  hdr: null,
  videoCodec: null,
  sizeGb: null,
  audio: [],
  subtitles: [],
  languages: [],
  unsure: false,
  runtimeTicks: null,
  bitrate: null,
};

function Detail({ item }: { item: ItemDetail }) {
  const tr = useT();
  const { t } = tr;
  const config = useConfig();
  const canMark = useCanMark();
  const household = usePrefer(config.language.audio);
  const title = titleOf(item);
  const canPick = useRouter().routesById["/_app/watch/$id"].options.staticData?.startsAsPicked === true;
  const kept = useTitleChoice(title);
  const picks = canPick ? kept : NO_CHOICE;
  const prefer = preferFor(household, picks);
  const isSeries = item.kind === "Series";
  const [caps] = useState(probeCaps);
  // "Play" chooses by what the line carries, so it is timed while the page is read.
  const auto = useQuality((s) => s.quality === "auto");
  useEffect(() => (auto ? timeWhenQuiet() : undefined), [auto]);
  const maxBitrate = useCap();
  const ranking = (x: ItemDetail) => ({
    caps,
    runtimeTicks: x.runtimeTicks,
    last: x.lastVersion,
    maxBitrate,
  });
  const choose = (x: ItemDetail, choice: TitleChoice = picks) => {
    const input: ChoiceInput = {
      ...ranking(x),
      prefer: preferFor(household, choice),
      originalLanguage: x.originalLanguage,
      picked: choice.audio,
    };
    return chooseVersion(x.versions, input);
  };
  // Only what the user picked here. The page shows a kept answer first, and which version was played last (or which
  // ones there are) can be different in the fresh one.
  const [picked, setPicked] = useState<string>();
  const [requestOpen, setRequestOpen] = useState(false);
  const pickedVersion = item.versions.find((v) => v.id === picked);
  const version = pickedVersion ?? choose(item);
  // A series starts one of its episodes, and only that knows its languages. A streamed one is looked up like a stream.
  const stays = useStays();
  const target = item.playTarget;
  const episode = useQuery({
    ...itemQuery(target?.id ?? ""),
    enabled: isSeries && target !== null && (stays || !target.streamOnly),
  });
  const plays = isSeries ? episode.data : item;
  const starts = isSeries ? plays && choose(plays) : version;
  useWarmStream(plays, starts, stays, `${picked ?? ""} ${picks.audio ?? ""}`);
  const pickVersion = (id: string) => {
    setPicked(id);
    const v = item.versions.find((x) => x.id === id);
    if (v && title === item.id) setTitleChoice(title, afterVersion(kept, versionLanguages(v)));
  };
  const pickAudioLanguage = (language: string) => {
    // One that only another version has: the picked one makes way for it.
    const stay = pickedVersion && versionLanguages(pickedVersion).includes(language) ? pickedVersion : undefined;
    if (!stay) setPicked(undefined);
    const input = { prefer: household, originalLanguage: plays?.originalLanguage ?? null, choice: NO_CHOICE };
    const usual = stay ?? (plays && choose(plays, NO_CHOICE)) ?? UNKNOWN;
    setTitleChoice(title, withAudio(kept, language, offerAudio(usual, [], input).current));
  };
  const similar = useQuery(similarQuery(item.id));
  const resume = item.progress != null && item.progress > 0;
  const playTarget = isSeries ? item.playTarget : item;
  const keep = config.features.includes("keep") && item.kind === "Movie";
  const streamOnly = !isSeries && item.versions.length > 0 && !item.versions.some((v) => v.origin === "local");
  // Files of the user's account whose names prove nothing: the user picks one, or none.
  const unsureOnly = item.versions.length > 0 && item.versions.every((v) => v.unsure);
  const resolved = resolvePrefer(prefer, item.originalLanguage);
  const firstChoice = resolved[0];
  // Only said when the versions name their languages: without that, nothing is known to be missing.
  const missingFirst =
    !isSeries &&
    item.versions.some((v) => versionLanguages(v).length > 0) &&
    item.versions.every((v) => languageRank(v, resolved) !== 0);

  return (
    <>
      <section className={TITLE_HEAD}>
        <div className="max-w-[680px]">
          {item.kind === "Episode" && item.seriesId && (
            <Link to="/item/$id" params={{ id: item.seriesId }} className="lg-eyebrow mb-3 hover:underline">
              {item.seriesName}
            </Link>
          )}
          <TitleName name={item.name} logo={item.logo} />
          <p className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-2">
            <span>{item.kind === "Episode" ? episodeLabel(item, tr) : metaLine(item, tr)}</span>
            {item.rating != null && (
              <span className="inline-flex items-center gap-1">
                <Star aria-hidden="true" className="size-3.5 fill-star text-star" />
                {formatNumber(item.rating, 1)}
              </span>
            )}
            {item.genres.length > 0 && <span className="text-ink-3">{item.genres.slice(0, 3).join(", ")}</span>}
          </p>
          {item.tagline && <p className="mt-3 text-[0.95rem] text-ink-2 italic">{item.tagline}</p>}
          {item.overview && (
            <p className="mt-3 max-w-[62ch] text-[0.95rem] leading-relaxed text-pretty text-ink-2">{item.overview}</p>
          )}

          <div data-start data-empty className="mt-6 flex flex-wrap items-center gap-2.5">
            {playTarget && (isSeries || version) ? (
              <Link
                to="/watch/$id"
                params={{ id: playTarget.id }}
                // Without a pick the player chooses in the same way, from an answer that is never a kept one.
                search={pickedVersion ? { v: pickedVersion.id } : {}}
                className="lg-btn lg-btn-primary lg-btn-hero max-sm:w-full"
              >
                <Play aria-hidden="true" className="fill-current" strokeWidth={2} />
                <span className="lg-btn-label">
                  {!isSeries && resume ? t("action.resume") : t("action.play")}
                  {isSeries && item.playTarget ? <small>{episodeLabel(item.playTarget, tr)}</small> : null}
                  {!isSeries && version ? <small>{versionShort(version, tr)}</small> : null}
                </span>
              </Link>
            ) : null}
            {canPick && playTarget && (isSeries || version) && (
              <TrackPicker
                series={item.kind !== "Movie"}
                version={starts ?? UNKNOWN}
                versions={plays?.versions ?? []}
                input={{ prefer: household, originalLanguage: plays?.originalLanguage ?? null, choice: picks }}
                ranking={ranking(plays ?? item)}
                onAudio={pickAudioLanguage}
                onChoice={(choice) => setTitleChoice(title, choice)}
              />
            )}
            {!isSeries && (item.versions.length > 1 || unsureOnly) && (
              <VersionMenu
                versions={item.versions}
                value={version?.id}
                onChange={pickVersion}
                prefer={prefer}
                originalLanguage={item.originalLanguage}
              />
            )}
            {!isSeries && version && (
              <DownloadButton
                target={{
                  itemId: item.id,
                  title: item.name,
                  mediaSourceId: version.id,
                  version: item.versions.length > 1 ? versionShort(version, tr) : undefined,
                }}
              />
            )}
            {item.kind !== "Episode" && <HeartButton item={item} keep={keep} />}
            {canMark && <WatchedButton target={{ ...item, title: item.name }} />}
            {isSeries && config.features.includes("requests") && item.tmdbId != null && (
              <>
                <button type="button" className="lg-btn lg-btn-glass lg-glass" onClick={() => setRequestOpen(true)}>
                  <Inbox aria-hidden="true" strokeWidth={1.8} />
                  <span>{t("item.requestSeasons")}</span>
                </button>
                <SeasonPicker tmdbId={item.tmdbId} title={item.name} open={requestOpen} onOpenChange={setRequestOpen} />
              </>
            )}
          </div>
          {!canPick && !isSeries && version && versionLanguagesLine(version, tr) && (
            <p className="mt-3 text-sm text-ink-2">{versionLanguagesLine(version, tr)}</p>
          )}
          {!isSeries && item.versions.length === 0 && (
            <p className="mt-3 text-sm text-ink-2">{t("player.noVersion")}</p>
          )}
          {unsureOnly && <p className="mt-3 max-w-[62ch] text-sm text-ink-2">{t("item.unsureOnly")}</p>}
          {missingFirst && firstChoice && (
            <p className="mt-3 text-sm text-ink-3">
              {t("item.noPreferred", { language: languageName(firstChoice, tr.lang) })}
            </p>
          )}
          {streamOnly && !item.favorite && (
            <p className="mt-3 text-sm text-ink-3">{keep ? t("item.streamOnlyKeep") : t("item.streamOnly")}</p>
          )}
        </div>
      </section>

      <div className="grid grid-cols-1 gap-(--lg-row-gap) pb-12">
        {isSeries && item.seasons.length > 0 && <Seasons series={item} seasons={item.seasons} />}
        {item.people.length > 0 && (
          <Row title={t("item.cast")}>
            {item.people.map((p) => (
              <PersonCard key={`${p.id}-${p.kind}-${p.role ?? ""}`} person={p} />
            ))}
          </Row>
        )}
        <SuggestionRow title={t("item.similar")} items={similar.data?.items ?? []} />
      </div>
    </>
  );
}

function VersionMenu({
  versions,
  value,
  onChange,
  prefer,
  originalLanguage,
}: {
  versions: Version[];
  value: string | undefined;
  onChange: (id: string) => void;
  prefer: readonly string[];
  originalLanguage: string | null;
}) {
  const tr = useT();
  const { t, tn } = tr;
  const groups = groupVersions(versions, prefer, originalLanguage);
  return (
    <Menu.Root>
      <Menu.Trigger
        className="lg-btn lg-btn-glass lg-glass"
        aria-label={`${t("version.menu")}: ${tn("version.count", versions.length)}`}
      >
        <span>{t("version.menu")}</span>
        <span className="text-ink-3">{formatNumber(versions.length)}</span>
        <ChevronDown aria-hidden="true" className="size-4" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={8} align="start" className="z-(--lg-z-overlay) outline-none">
          <Menu.Popup className="lg-menu lg-popover max-h-[60vh] w-[min(440px,92vw)] overflow-y-auto">
            <Menu.RadioGroup value={value} onValueChange={(v) => onChange(String(v))}>
              {groups.map((g) => (
                <Menu.Group key={g.label}>
                  {namesGroups(groups) && (
                    <Menu.GroupLabel className="px-3 pt-2 pb-1 font-mono text-2xs font-medium tracking-eyebrow text-ink-3 uppercase">
                      {t(g.label)}
                    </Menu.GroupLabel>
                  )}
                  {g.versions.map((v) => (
                    <Menu.RadioItem key={v.id} value={v.id} className="lg-menu-item h-auto min-h-12 items-start py-2">
                      <span className="mt-0.5 w-4 shrink-0">
                        <Menu.RadioItemIndicator>
                          <Check aria-hidden="true" className="size-4" />
                        </Menu.RadioItemIndicator>
                      </span>
                      <span className="min-w-0">
                        <span className="flex items-center gap-2">
                          {v.origin === "local" && <HardDrive aria-hidden="true" className="size-3.5 text-ok" />}
                          <span className="truncate font-semibold">{versionShort(v, tr)}</span>
                          {v.sizeGb != null && (
                            <span className="text-xs text-ink-3">
                              {t("version.size", { size: formatNumber(v.sizeGb, 1) })}
                            </span>
                          )}
                        </span>
                        {/* a name the user has to judge is shown whole: its part and year come last */}
                        <span className={cn("block text-xs text-ink-3", v.unsure ? "break-words" : "truncate")}>
                          {versionDetail(v, tr)}
                        </span>
                      </span>
                    </Menu.RadioItem>
                  ))}
                </Menu.Group>
              ))}
            </Menu.RadioGroup>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** The heart: "Keep" (download and keep it) for films with the feature `keep`, else a plain favourite. */
function HeartButton({ item, keep }: { item: ItemDetail; keep: boolean }) {
  const tr = useT();
  const { t } = tr;
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (on: boolean) => api.favorite(item.id, on),
    onSuccess: (_d, on) => {
      qc.setQueryData<ItemDetail>(["item", item.id], (old) => (old ? { ...old, favorite: on } : old));
      void qc.invalidateQueries({ queryKey: ["home"] });
      void qc.invalidateQueries({ queryKey: ["library"] });
    },
    onError: () => toast(t("item.saveFailed")),
  });
  const on = save.isPending ? save.variables : item.favorite;
  const label = keep ? (on ? t("item.kept") : t("item.keep")) : t("item.favourite");
  const title = keep
    ? on
      ? t("item.keptTitle")
      : t("item.keepTitle")
    : on
      ? t("item.favouriteOnTitle")
      : t("item.favouriteTitle");
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={() => save.mutate(!on)}
      disabled={save.isPending}
      title={title}
      className={cn("lg-btn lg-btn-glass lg-glass", on && "text-keep")}
    >
      <Heart aria-hidden="true" className={cn("size-4", on && "fill-current")} />
      <span>{label}</span>
    </button>
  );
}

function Seasons({ series, seasons }: { series: ItemDetail; seasons: Season[] }) {
  const { t } = useT();
  const seriesId = series.id;
  const canDownload = useCanDownload();
  const canMark = useCanMark();
  const [seasonId, setSeasonId] = useState(seasons[0]?.id ?? "");
  const episodes = useQuery({
    queryKey: ["episodes", seriesId, seasonId],
    queryFn: ({ signal }) => api.episodes(seriesId, seasonId, { signal }),
    enabled: Boolean(seasonId),
    staleTime: 30_000,
  });
  const failure = useFailure(seasonId, episodes, () => episodes.refetch({ cancelRefetch: false }));
  const nameOf = (s: Season) => (s.index != null ? t("meta.season", { n: s.index }) : s.name);
  const season = seasons.find((s) => s.id === seasonId);
  return (
    <section aria-label={t("item.episodes")} className="min-w-0">
      <fieldset className="mb-3 flex min-w-0 flex-wrap gap-2 pr-(--lg-gutter-r) pl-(--lg-gutter-l)">
        <legend className="sr-only">{t("item.seasons")}</legend>
        {seasons.map((s) => (
          <button
            key={s.id}
            type="button"
            aria-pressed={s.id === seasonId}
            onClick={() => setSeasonId(s.id)}
            className={cn(
              "lg-btn lg-btn-sm max-w-full",
              s.id === seasonId ? "lg-btn-primary" : "lg-btn-glass lg-glass",
            )}
          >
            <span className="truncate">{nameOf(s)}</span>
          </button>
        ))}
        {canMark && season?.played !== undefined && (
          <WatchedButton
            key={season.id}
            target={{
              id: season.id,
              kind: "Season",
              seriesId,
              title: t("watched.season", { series: series.name, season: nameOf(season) }),
              played: season.played,
            }}
          />
        )}
      </fieldset>
      {failure.error !== null && !episodes.data ? (
        <Failed onRetry={failure.retry} className="pr-(--lg-gutter-r) pl-(--lg-gutter-l)">
          {t("item.episodesFailed")}
        </Failed>
      ) : (
        episodes.isPending && (
          // as high as the cards with their two lines, so what is below stays where it is
          <div className="pb-11">
            <p role="status" className="sr-only">
              {t("common.loading")}
            </p>
            <RowSkeleton wide />
          </div>
        )
      )}
      <ul className="lg-row -mt-1.5 flex snap-x scroll-pr-(--lg-gutter-r) scroll-pl-(--lg-gutter-l) gap-3 overflow-x-auto pt-1.5 pr-(--lg-gutter-r) pb-2 pl-(--lg-gutter-l)">
        {episodes.data?.episodes.map((e) => (
          <WideCard
            key={e.id}
            item={e}
            play
            inSeries
            action={[
              canDownload && <DownloadButton key="load" small target={{ itemId: e.id, title: e.name }} />,
              canMark && <WatchedButton key="watched" small target={{ ...e, title: e.name }} />,
            ]}
          />
        ))}
      </ul>
    </section>
  );
}
