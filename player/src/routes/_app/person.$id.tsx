import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import type { PersonDetail } from "../../../../src/player/contracts.ts";
import { SuggestionCard } from "../../features/home/suggestions.tsx";
import { creditLine } from "../../features/item/person-card.tsx";
import { type Preview, personPreviewKey, previewOf } from "../../features/item/preview.ts";
import { personMoreQuery, personQuery } from "../../features/item/queries.ts";
import { BackButton } from "../../features/shell/back-button.tsx";
import { useConfig } from "../../features/shell/config.ts";
import { useT } from "../../i18n/index.ts";
import type { Translator } from "../../i18n/translate.ts";
import { cn } from "../../lib/cn.ts";
import { errorText } from "../../lib/errors.ts";
import { formatDay } from "../../lib/format.ts";
import { sized, srcSet } from "../../lib/image.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";
import { Failed, GhostTiles } from "../../ui/empty-state.tsx";
import { PosterCard, PosterGrid } from "../../ui/media.tsx";

/** Someone from a title's cast and crew: who they are, what the library has with them, then what else there is. */
export const Route = createFileRoute("/_app/person/$id")({
  loader: ({ context, params, preload: ahead }) =>
    void context.queryClient.prefetchQuery(personQuery(params.id, { ahead })),
  component: PersonPage,
});

function PersonPage() {
  const tr = useT();
  const { t } = tr;
  const { id } = Route.useParams();
  const { features } = useConfig();
  const streaming = features.includes("streaming");
  const person = useQuery(personQuery(id));
  // Jellyfin looks someone up first when it knows little of them, and their other titles go by what it finds.
  const more = useQuery({
    ...personMoreQuery(id),
    enabled: person.isSuccess && (streaming || features.includes("requests")),
  });
  const preview = previewOf(personPreviewKey(id));
  useDocumentTitle(person.data?.name ?? preview?.name ?? t("item.cast"));

  if (person.isError && !person.data) {
    return (
      <div className="relative pt-[calc(160px+var(--lg-topbar-inset))] pr-(--lg-gutter-r) pl-(--lg-gutter-l) text-ink-3">
        <BackButton />
        <Failed onRetry={() => void person.refetch()}>{errorText(person.error, tr)}</Failed>
      </div>
    );
  }
  const library = [...(person.data?.library ?? []), ...(more.data?.library ?? [])];
  const titles = more.data?.titles ?? [];
  return (
    <div className="relative">
      <BackButton />
      <Header key={id} id={id} person={person.data} preview={preview} />
      <div
        data-start
        data-empty={person.data && !more.isLoading ? "" : undefined}
        className="grid grid-cols-1 gap-10 pr-(--lg-gutter-r) pb-12 pl-(--lg-gutter-l)"
      >
        {person.isPending && (
          <div role="status">
            <span className="sr-only">{t("common.loading")}</span>
            <GhostTiles shape="poster" count={6} className="lg-fade-down max-h-80 overflow-hidden" />
          </div>
        )}
        {library.length > 0 && (
          <Titles title={t("search.library")}>
            {library.map((x) => (
              <PosterCard key={x.id} item={x} sub={creditLine(x, tr)} className="w-auto" />
            ))}
          </Titles>
        )}
        {titles.length > 0 && (
          <Titles title={t(streaming ? "search.catalog" : "search.notInLibrary")}>
            {titles.map((x) => (
              <SuggestionCard
                key={`${x.kind}-${x.tmdbId}`}
                item={x}
                sub={creditLine(x, tr)}
                requested={x.requested}
                className="w-auto"
              />
            ))}
          </Titles>
        )}
        {more.isLoading && (
          <p role="status" className="animate-pulse text-ink-3 motion-reduce:animate-none">
            {t("common.loading")}
          </p>
        )}
        {more.isError && <p className="text-ink-3">{t("person.moreFailed")}</p>}
        {person.data && !more.isLoading && !more.isError && library.length === 0 && titles.length === 0 && (
          <p className="text-ink-3">{t("person.nothing")}</p>
        )}
      </div>
    </div>
  );
}

function Titles({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h2 className="mb-3 text-2xl font-bold tracking-tight">{title}</h2>
      <PosterGrid>{children}</PosterGrid>
    </section>
  );
}

/** Before the answer is there, what the card on the title's page showed. */
function Header({
  id,
  person,
  preview,
}: {
  id: string;
  person: PersonDetail | undefined;
  preview: Preview | undefined;
}) {
  const tr = useT();
  const name = person?.name ?? preview?.name ?? "";
  const image = person ? person.image : (preview?.poster ?? null);
  const life = person ? lifeLines(person, tr) : [];
  return (
    <section
      aria-busy={!person}
      className="relative isolate grid grid-cols-[auto_minmax(0,1fr)] items-end gap-x-5 gap-y-5 pt-[calc(var(--lg-topbar-h)+var(--lg-topbar-inset)+64px)] pr-(--lg-gutter-r) pb-10 pl-(--lg-gutter-l) md:grid-rows-[1fr_auto] md:gap-x-10"
    >
      <div aria-hidden="true" className="lg-page-glow" />
      <Portrait key={image} name={name} image={image} small={!image && !person?.biography} />
      <div className="min-w-0 md:self-end">
        <h1 className="text-display leading-[1.05] font-black tracking-tighter text-balance wrap-anywhere">{name}</h1>
        {person && person.jobs.length > 0 && (
          <p className="mt-3 text-sm font-semibold text-ink-2">
            {person.jobs.map((j) => tr.t(`person.${j}`)).join(" · ")}
          </p>
        )}
        {life.map((line) => (
          <p key={line} className="mt-1 text-sm text-ink-3">
            {line}
          </p>
        ))}
      </div>
      {person?.biography && <Biography id={id} text={person.biography} />}
    </section>
  );
}

function lifeLines({ born, died, birthplace }: PersonDetail, { t, lang }: Translator): string[] {
  const birth =
    born && birthplace
      ? t("person.bornIn", { when: formatDay(born, lang), where: birthplace })
      : born
        ? t("person.born", { when: formatDay(born, lang) })
        : birthplace && t("person.from", { where: birthplace });
  return [birth, died && t("person.died", { when: formatDay(died, lang) })].filter((x): x is string => Boolean(x));
}

/** `small`: with neither a photo nor a text beside it, a large empty one would be all there is to see. */
function Portrait({ name, image, small }: { name: string; image: string | null; small: boolean }) {
  const [failed, setFailed] = useState(false);
  return (
    <div
      className={cn(
        "relative aspect-[2/3] self-start overflow-hidden rounded-lg bg-surface-2 shadow-lg ring-1 ring-line-faint md:row-span-2",
        small ? "w-[clamp(88px,10vw,128px)]" : "w-[clamp(104px,18vw,220px)]",
      )}
    >
      {image && !failed ? (
        <img
          src={sized(image, 440)}
          srcSet={srcSet(image, [220, 440, 660])}
          sizes="(max-width: 640px) 104px, 220px"
          alt=""
          onError={() => setFailed(true)}
          className="absolute inset-0 size-full object-cover"
        />
      ) : (
        <span
          aria-hidden="true"
          className="lg-ghost absolute inset-0 grid place-items-center text-[clamp(2rem,4vw,3.5rem)] font-black text-ink-3"
        >
          {Array.from(name)[0] ?? ""}
        </span>
      )}
    </div>
  );
}

/** Whose biography is open: coming back from a title finds the page as long as it was, and so at the same place. */
const opened = new Set<string>();

function Biography({ id, text }: { id: string; text: string }) {
  const { t } = useT();
  const [open, setOpen] = useState(() => opened.has(id));
  const [long, setLong] = useState(open);
  const p = useRef<HTMLParagraphElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another text has another length
  useLayoutEffect(() => {
    if (open) return;
    const measure = () => {
      if (p.current) setLong(p.current.scrollHeight > p.current.clientHeight + 1);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open, text]);
  const toggle = () => {
    if (open) opened.delete(id);
    else opened.add(id);
    setOpen(!open);
  };
  return (
    <div className="col-span-2 max-w-[72ch] self-start md:col-span-1 md:col-start-2">
      <p
        ref={p}
        className={cn(
          "text-[0.95rem] leading-relaxed text-pretty whitespace-pre-line text-ink-2",
          !open && "line-clamp-5",
        )}
      >
        {text}
      </p>
      {long && (
        <button
          type="button"
          aria-expanded={open}
          onClick={toggle}
          className="mt-2 rounded-sm text-sm font-semibold text-ink underline-offset-4 hover:underline"
        >
          {t(open ? "person.readLess" : "person.readMore")}
        </button>
      )}
    </div>
  );
}
