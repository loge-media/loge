import { useQuery } from "@tanstack/react-query";
import { Info } from "lucide-react";
import { useState } from "react";
import type { Me } from "../../../../src/player/contracts.ts";
import { desktop } from "../../../../web/src/lib/edition.ts";
import { useT } from "../../i18n/index.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";
import { Wordmark } from "../../ui/brand-mark.tsx";
import { PosterWall } from "../../ui/poster-wall.tsx";
import { useConfig } from "../shell/config.ts";
import { LoginForm } from "./login-form.tsx";
import { ProfilePicker } from "./profile-picker.tsx";
import { profilesQuery } from "./session.ts";

export function LoginPage({ onSuccess }: { onSuccess: (me: Me) => void }) {
  const { t } = useT();
  const { features } = useConfig();
  const [other, setOther] = useState(false);
  // From outside, and when this fails, there is nobody to pick: the form is always there.
  const profiles = useQuery(profilesQuery);
  const list = profiles.data?.profiles ?? [];
  const pick = list.length > 0 && !other;
  useDocumentTitle(t(pick ? "profiles.title" : "login.submit"));
  const eyebrow = [features.includes("films") && t("nav.films"), features.includes("series") && t("nav.series")]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="relative isolate flex min-h-dvh flex-col overflow-hidden">
      <div className="absolute inset-0 -z-10">
        <PosterWall
          columns={9}
          rows={4}
          tilt="rotateX(10deg) rotateY(-16deg) rotateZ(-5deg)"
          className="opacity-90 blur-[1.5px] saturate-[1.15]"
          gridClassName="top-[-14%] left-[-6%] w-[124%] max-md:top-[-4%] max-md:left-[-40%] max-md:w-[230%]"
        />
        <div className="lg-projector" />
        <div className="lg-scrim-login max-md:hidden" />
        <div className="lg-scrim-login-phone md:hidden" />
      </div>

      <header className="pt-[max(clamp(16px,2vw,24px),env(safe-area-inset-top))] pr-(--lg-gutter-r) pl-(--lg-gutter-l)">
        <div className="mx-auto flex w-full max-w-[1240px]">
          <Wordmark className="max-md:text-[19px]" />
        </div>
      </header>

      {/* Anchored to the top from md up, so an error message only extends the card downwards. */}
      <main
        id="main"
        tabIndex={-1}
        className="flex flex-1 items-end pt-10 pr-(--lg-gutter-r) pb-[max(clamp(20px,5vh,64px),env(safe-area-inset-bottom))] pl-(--lg-gutter-l) outline-none md:items-start md:pt-[clamp(40px,18vh,220px)]"
      >
        <div className="mx-auto grid w-full max-w-[1240px] items-end gap-8 md:grid-cols-[minmax(0,1fr)_minmax(340px,410px)] md:gap-12 lg:items-center">
          <div className="max-w-[560px] max-md:mt-[14vh]">
            {eyebrow && <p className="lg-eyebrow">{eyebrow}</p>}
            <h1 className="mt-3 text-[clamp(2.25rem,5vw,4rem)] leading-[1.02] font-black tracking-tighter text-balance">
              {t("login.headline")}
            </h1>
            <p className="mt-4 max-w-[46ch] text-[clamp(0.9375rem,1.2vw,1.0625rem)] leading-relaxed text-pretty text-ink-2 max-md:hidden">
              {t("login.sub")}
            </p>
          </div>

          <section aria-labelledby="login-title" className="lg-popover w-full rounded-3xl p-6 sm:p-7">
            <h2 id="login-title" className="text-2xl font-bold tracking-tight">
              {pick ? t("profiles.title") : t("login.title")}
            </h2>
            {profiles.isPending ? (
              <div className="min-h-64" />
            ) : pick ? (
              <div className="mt-5">
                <ProfilePicker list={list} onSuccess={onSuccess} />
              </div>
            ) : (
              <>
                <p className="mt-1 mb-5 text-md text-ink-3">{t(desktop ? "login.leadDesktop" : "login.lead")}</p>
                <LoginForm onSuccess={onSuccess} />
              </>
            )}
            {list.length > 0 && (
              <button
                type="button"
                className="mt-5 cursor-pointer text-sm text-ink-3 underline underline-offset-4 hover:text-ink"
                onClick={() => setOther(!other)}
              >
                {pick ? t("profiles.other") : t("profiles.all")}
              </button>
            )}
            <p className="mt-5 flex items-start gap-2 border-t border-line-soft pt-4 text-sm text-ink-3">
              <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.8} />
              {t("login.hint")}
            </p>
          </section>
        </div>
      </main>
    </div>
  );
}
