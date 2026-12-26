import { Dialog } from "@base-ui/react/dialog";
import { ScrollArea } from "@base-ui/react/scroll-area";
import { useQuery } from "@tanstack/react-query";
import { Clapperboard, Cloud, Code, HardDrive, Heart, Inbox, type LucideIcon, X } from "lucide-react";
import type { ReactNode } from "react";
import { desktop } from "../../../../web/src/lib/edition.ts";
import tmdbLogo from "../../assets/tmdb.svg";
import { useT } from "../../i18n/index.ts";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { SOURCE_URL } from "../../lib/source.ts";
import { BrandMark } from "../../ui/brand-mark.tsx";
import { useAboutDialog } from "./about-store.ts";
import { useConfig } from "./config.ts";

/** TMDB's own words, which its API terms (§3, read 2026-12-26) ask for: not translated. */
const TMDB_NOTICE =
  "This product uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.";

type Tone = "ok" | "down" | "pending";

const TONE_DOT: Record<Tone, string> = {
  ok: "bg-ok",
  down: "bg-danger",
  pending: "bg-ink-3 animate-pulse motion-reduce:animate-none",
};

/**
 * What this player is and how it works here. Explains only the features that are on and names no service the
 * household did not set up: Jellyfin always, Seerr only with requests.
 */
export function AboutDialog() {
  const { t } = useT();
  const open = useAboutDialog((s) => s.open);
  const setOpen = useAboutDialog((s) => s.setOpen);
  const config = useConfig();
  const on = (f: (typeof config.features)[number]) => config.features.includes(f);
  const health = useQuery({
    queryKey: ["health"],
    queryFn: ({ signal }) => api.health({ signal }),
    enabled: open,
    staleTime: 15_000,
  });

  const status = (ok: boolean | null | undefined): { tone: Tone; label: string } => {
    if (health.isError) return { tone: "down", label: t("about.unknown") };
    if (ok === undefined || ok === null) return { tone: "pending", label: t("about.checking") };
    return ok ? { tone: "ok", label: t("about.ok") } : { tone: "down", label: t("about.down") };
  };
  const release = health.data?.release ?? config.release;

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Backdrop className="lg-backdrop" />
        <Dialog.Popup className="lg-dialog lg-popover">
          <header className="flex items-start gap-4 px-6 pt-6 pb-4">
            <BrandMark className="mt-1 size-9" />
            <div className="min-w-0 flex-1">
              <Dialog.Title className="text-2xl font-bold tracking-tight">{t("about.title")}</Dialog.Title>
              <Dialog.Description className="mt-1 text-md text-ink-2">
                {t(desktop ? "about.leadDesktop" : "about.lead")}
              </Dialog.Description>
            </div>
            <Dialog.Close className="lg-icon-btn lg-glass -mt-1 -mr-2" aria-label={t("common.close")}>
              <X aria-hidden="true" strokeWidth={1.8} />
            </Dialog.Close>
          </header>

          <ScrollArea.Root className="lg-scroll border-t border-line-soft">
            <ScrollArea.Viewport className="lg-scroll-viewport" aria-label={t("about.title")}>
              <ScrollArea.Content className="grid gap-7 px-6 pt-5 pb-7" style={{ minWidth: 0 }}>
                <section aria-labelledby="about-status">
                  <SectionTitle id="about-status">{t("about.status")}</SectionTitle>
                  <ul className="mt-3 grid gap-2">
                    <ServiceRow
                      icon={Clapperboard}
                      name={t("about.mediaServer")}
                      purpose={t("about.mediaServerPurpose")}
                      status={status(health.data?.jellyfin)}
                    />
                    {on("requests") && (
                      <ServiceRow
                        icon={Inbox}
                        name={t("about.requestsService")}
                        purpose={t("about.requestsPurpose")}
                        status={status(health.data?.seerr)}
                      />
                    )}
                  </ul>
                </section>

                <section aria-labelledby="about-how">
                  <SectionTitle id="about-how">{t("about.how")}</SectionTitle>
                  <dl className="mt-3 grid gap-4 text-md leading-relaxed text-ink-2">
                    <Explainer icon={HardDrive} term={t("about.local")}>
                      {t("about.localText")}
                    </Explainer>
                    {on("streaming") && (
                      <Explainer icon={Cloud} term={t("about.stream")}>
                        {t("about.streamText")}
                      </Explainer>
                    )}
                    {on("keep") ? (
                      <Explainer icon={Heart} term={t("about.keep")}>
                        {t("about.keepText")}
                      </Explainer>
                    ) : (
                      <Explainer icon={Heart} term={t("about.favourite")}>
                        {t("about.favouriteText")}
                      </Explainer>
                    )}
                    {on("requests") && (
                      <Explainer icon={Inbox} term={t("about.requests")}>
                        {t("about.requestsText")}
                      </Explainer>
                    )}
                  </dl>
                </section>

                <section aria-labelledby="about-version" className="text-sm text-ink-3">
                  <SectionTitle id="about-version">{t("about.version")}</SectionTitle>
                  <p className="mt-2 font-mono">
                    {release ? t("about.release", { release }) : t("about.releaseUnknown")}
                  </p>
                  <p className="mt-2">
                    <a
                      href={SOURCE_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 text-accent underline-offset-4 hover:underline"
                    >
                      <Code aria-hidden="true" className="size-4" strokeWidth={1.8} />
                      {t("about.source")}
                    </a>
                  </p>
                  {/* the logo as TMDB publishes it: same colours and proportions, smaller than Loge's own mark */}
                  <a
                    href="https://www.themoviedb.org"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-5 inline-block"
                  >
                    <img src={tmdbLogo} alt="TMDB" width={92} height={12} className="h-3 w-auto" />
                  </a>
                  <p className="mt-1.5 text-pretty" lang="en">
                    {TMDB_NOTICE}
                  </p>
                </section>
              </ScrollArea.Content>
            </ScrollArea.Viewport>
            <ScrollArea.Scrollbar className="lg-scrollbar">
              <ScrollArea.Thumb className="lg-scroll-thumb" />
            </ScrollArea.Scrollbar>
          </ScrollArea.Root>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function SectionTitle({ id, children }: { id: string; children: ReactNode }) {
  return (
    <h3 id={id} className="font-mono text-xs font-medium tracking-eyebrow text-ink-3 uppercase">
      {children}
    </h3>
  );
}

function ServiceRow({
  icon: Icon,
  name,
  purpose,
  status,
}: {
  icon: LucideIcon;
  name: string;
  purpose: string;
  status: { tone: Tone; label: string };
}) {
  return (
    <li className="flex items-start gap-3.5 rounded-xl bg-surface-2 px-3.5 py-3 shadow-[inset_0_0_0_1px_var(--lg-line-faint)]">
      <span className="grid size-10 shrink-0 place-items-center rounded-md bg-surface-4 text-accent">
        <Icon aria-hidden="true" className="size-5" strokeWidth={1.8} />
      </span>
      <span className="min-w-0 flex-1 pt-0.5">
        <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <span className="text-md font-semibold">{name}</span>
          <span className="flex items-center gap-2 text-sm text-ink-2">
            <span aria-hidden="true" className={cn("size-2 self-center rounded-pill", TONE_DOT[status.tone])} />
            {status.label}
          </span>
        </span>
        <span className="mt-0.5 block text-sm text-pretty text-ink-3">{purpose}</span>
      </span>
    </li>
  );
}

function Explainer({ icon: Icon, term, children }: { icon: LucideIcon; term: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[20px_minmax(0,1fr)] gap-x-3">
      <Icon aria-hidden="true" className="mt-0.5 size-5 text-ink-3" strokeWidth={1.8} />
      <dt className="font-semibold text-ink">{term}</dt>
      <dd className="col-start-2 mt-0.5">{children}</dd>
    </div>
  );
}
