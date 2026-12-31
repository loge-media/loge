import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Clapperboard, Info, Play, Search } from "lucide-react";
import { useState } from "react";
import type { Me, MediaCard } from "../../../../src/player/contracts.ts";
import { desktop } from "../../../../web/src/lib/edition.ts";
import { useT } from "../../i18n/index.ts";
import { formatLongDate } from "../../lib/format.ts";
import { sized } from "../../lib/image.ts";
import { useFailure } from "../../lib/use-failure.ts";
import { EmptyState, Failed } from "../../ui/empty-state.tsx";
import { episodeLine, metaLine, PosterCard, Row, RowSkeleton, WideCard } from "../../ui/media.tsx";
import { PosterWall } from "../../ui/poster-wall.tsx";
import { greetingKey } from "../auth/session.ts";
import { rememberPreview } from "../item/preview.ts";
import { cardTarget, useCanMark, WatchedButton } from "../item/watched-button.tsx";
import { useLibraryAhead } from "../library/ahead.ts";
import { DEFAULT_SORT } from "../library/queries.ts";
import { useConfig } from "../shell/config.ts";
import { homeQuery } from "./queries.ts";
import { SuggestionRow, useSuggestions } from "./suggestions.tsx";

export function StartPage({ me }: { me: Me }) {
  const tr = useT();
  const { t } = tr;
  const canMark = useCanMark();
  const [now] = useState(() => new Date());
  const home = useQuery(homeQuery);
  const failure = useFailure("home", home, () => home.refetch({ cancelRefetch: false }));
  const pending = home.isPending && failure.error === null;
  const suggestions = useSuggestions();
  const { features, history } = useConfig();
  useLibraryAhead(
    me.userId,
    (["films", "series"] as const)
      .filter((kind) => features.includes(kind))
      .map((kind) => ({ kind, sort: DEFAULT_SORT })),
    { ready: home.isSuccess && !home.isFetching, at: home.dataUpdatedAt },
  );
  const more = suggestions.data;
  const data = home.data;
  const empty =
    data &&
    !data.hero &&
    [data.resume, data.recent, data.nextUp, data.latestFilms, data.latestSeries].every((r) => r.length === 0);

  return (
    <>
      {data?.hero ? (
        <Hero item={data.hero} />
      ) : (
        <section className="relative isolate flex min-h-[clamp(380px,56vh,600px)] items-end pt-28 pr-(--lg-gutter-r) pb-10 pl-(--lg-gutter-l)">
          <div className="absolute inset-0 -z-10 overflow-hidden">
            <PosterWall
              columns={8}
              rows={3}
              posters={[...(more?.films ?? []), ...(more?.series ?? [])].flatMap((x) => x.poster ?? [])}
              tilt="rotateY(-20deg) rotateZ(-4deg)"
              className="opacity-85"
              gridClassName="top-[-4%] left-[34%] w-[80%] max-md:top-[2%] max-md:left-[-18%] max-md:w-[190%]"
            />
            <div className="lg-scrim-hero max-md:hidden" />
            <div className="lg-scrim-hero-phone md:hidden" />
          </div>
          <div className="max-w-[620px]">
            <p className="lg-eyebrow">{formatLongDate(now, tr.lang)}</p>
            <h1 className="mt-3.5 text-display leading-[1.02] font-black tracking-tighter text-balance">
              {/* Loge Desktop's one account has a made-up name */}
              {desktop ? `${t(greetingKey(now))}.` : t("greet.line", { greeting: t(greetingKey(now)), name: me.name })}
            </h1>
          </div>
        </section>
      )}

      {/* not before the library has answered: the suggestions can be faster, and are not what comes first */}
      <div data-start={data && ""} className="grid grid-cols-1 gap-(--lg-row-gap) pt-1.5 pb-10">
        {(pending || (empty && suggestions.loading && !suggestions.any)) && (
          <>
            <RowSkeleton wide={pending} />
            <RowSkeleton />
          </>
        )}
        {failure.error !== null && (
          <Failed onRetry={failure.retry} className="pl-(--lg-gutter-l)">
            {t("start.unreachable")}
          </Failed>
        )}
        {empty && !suggestions.loading && !suggestions.any && (
          <EmptyState
            icon={Clapperboard}
            title={t("start.emptyTitle")}
            shape="poster"
            className="pr-(--lg-gutter-r) pl-(--lg-gutter-l)"
          >
            {t(desktop ? "start.emptyBodyDesktop" : "start.emptyBody")}
            {desktop && (
              <Link to="/search" className="lg-btn lg-btn-primary mx-auto mt-5 flex w-fit">
                <Search aria-hidden="true" strokeWidth={2} />
                {t("nav.search")}
              </Link>
            )}
          </EmptyState>
        )}
        {data && data.resume.length > 0 && (
          <Row title={t("start.continue")}>
            {data.resume.map((item) => (
              <WideCard
                key={item.id}
                item={item}
                play
                action={canMark && <WatchedButton small target={cardTarget(item, tr)} />}
              />
            ))}
          </Row>
        )}
        {data && data.nextUp.length > 0 && (
          <Row title={t("start.nextUp")}>
            {data.nextUp.map((item) => (
              <WideCard
                key={item.id}
                item={item}
                play
                action={canMark && <WatchedButton small target={cardTarget(item, tr)} />}
              />
            ))}
          </Row>
        )}
        {more?.because.map((b) => (
          <SuggestionRow
            key={`${b.name}-${b.items[0]?.tmdbId}`}
            title={t("start.because", { title: b.name })}
            items={b.items}
          />
        ))}
        {data && data.latestFilms.length > 0 && (
          <Row
            title={t("start.latestFilms")}
            aside={
              <Link to="/films" className="text-sm text-ink-3 hover:text-ink">
                {t("common.all")}
              </Link>
            }
          >
            {data.latestFilms.map((item) => (
              <PosterCard key={item.id} item={item} />
            ))}
          </Row>
        )}
        {data && data.latestSeries.length > 0 && (
          <Row
            title={t("start.latestSeries")}
            aside={
              <Link to="/series" className="text-sm text-ink-3 hover:text-ink">
                {t("common.all")}
              </Link>
            }
          >
            {data.latestSeries.map((item) => (
              <PosterCard key={item.id} item={item} />
            ))}
          </Row>
        )}
        {more && (
          <>
            <SuggestionRow title={t("start.library")} items={more.library} />
            <SuggestionRow title={t("start.popularFilms")} items={more.films} />
            <SuggestionRow title={t("start.popularSeries")} items={more.series} />
          </>
        )}
        {data && data.recent.length > 0 && (
          <Row
            title={t("start.recent")}
            aside={
              history && (
                <Link to="/history" className="text-sm text-ink-3 hover:text-ink">
                  {t("common.all")}
                </Link>
              )
            }
          >
            {data.recent.map((item) => (
              <WideCard key={item.id} item={item} />
            ))}
          </Row>
        )}
      </div>
    </>
  );
}

function Hero({ item }: { item: MediaCard }) {
  const tr = useT();
  const { t } = tr;
  const resume = item.progress != null && item.progress > 0;
  const isEpisode = item.kind === "Episode";
  const title = isEpisode ? (item.seriesName ?? item.name) : item.name;
  const detailId = isEpisode && item.seriesId ? item.seriesId : item.id;
  return (
    <section
      data-hero
      className="relative isolate flex min-h-[clamp(440px,68vh,720px)] items-end pt-28 pr-(--lg-gutter-r) pb-[clamp(28px,3.4vw,48px)] pl-(--lg-gutter-l)"
    >
      <div data-title-art className="absolute inset-0 -z-10 overflow-hidden">
        {item.backdrop && (
          <img
            src={sized(item.backdrop, 1920, 78)}
            alt=""
            className="lg-kenburns absolute inset-0 size-full object-cover object-[70%_20%]"
          />
        )}
        <div className="lg-hero-scrim" />
      </div>
      <div data-hero-text className="max-w-[640px]">
        <p className="lg-eyebrow">{resume ? t("hero.continue") : t("hero.new")}</p>
        {item.logo ? (
          <>
            <img
              src={sized(item.logo, 800, 90)}
              alt=""
              className="mt-4 max-h-[clamp(72px,12vw,150px)] w-auto max-w-[min(520px,80vw)] object-contain object-left"
            />
            <h1 className="sr-only">{title}</h1>
          </>
        ) : (
          <h1 className="mt-3.5 text-display leading-[1.02] font-black tracking-tighter text-balance">{title}</h1>
        )}
        <p className="mt-4 text-sm text-ink-2">{isEpisode ? episodeLine(item, tr) : metaLine(item, tr)}</p>
        {item.overview && (
          <p className="mt-3 line-clamp-3 max-w-[56ch] text-[0.95rem] leading-relaxed text-pretty text-ink-2">
            {item.overview}
          </p>
        )}
        <div className="mt-6 flex flex-wrap items-center gap-2.5">
          <Link
            to="/watch/$id"
            params={{ id: item.id }}
            data-start
            className="lg-btn lg-btn-primary lg-btn-hero max-sm:w-full"
          >
            <Play aria-hidden="true" className="fill-current" strokeWidth={2} />
            <span className="lg-btn-label">{resume ? t("action.resume") : t("action.play")}</span>
          </Link>
          <Link
            to="/item/$id"
            params={{ id: detailId }}
            onClick={() => rememberPreview(detailId, { ...item, name: title, year: isEpisode ? null : item.year })}
            className="lg-btn lg-btn-glass lg-glass max-sm:w-full"
          >
            <Info aria-hidden="true" strokeWidth={2} />
            <span>{t("action.details")}</span>
          </Link>
        </div>
      </div>
    </section>
  );
}
