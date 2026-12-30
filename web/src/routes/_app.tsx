// Signed-in area: wizard steps on the first run; afterwards the main navigation, with the same pages under Settings.
import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link, Outlet, redirect, useLocation } from "@tanstack/react-router";
import { type RefObject, Suspense, useEffect, useRef } from "react";
import { configQuery, stateQuery } from "../lib/api.ts";
import { isSetting, mainFor, settingsFor, stepOf, stepOrder, stepsFor } from "../lib/steps.ts";
import { useNews } from "../lib/updates.ts";
import { Spinner } from "../ui/form.tsx";
import { useSeen } from "../ui/page.tsx";
import { Shell } from "../ui/shell.tsx";
import { SignInAgain } from "../ui/sign-in.tsx";

export const Route = createFileRoute("/_app")({
  beforeLoad: async ({ context: { queryClient }, location }) => {
    const s = await queryClient.fetchQuery(stateQuery);
    if (!s.admin) throw redirect({ to: "/setup" });
    if (!s.user) throw redirect({ to: "/login", search: { next: location.pathname } });
  },
  loader: ({ context: { queryClient } }) => queryClient.ensureQueryData(configQuery),
  component: AppLayout,
});

/** After setup: the pill in the top bar. */
function MainNav() {
  const { data: cfg } = useSuspenseQuery(configQuery);
  const path = useLocation({ select: (l) => l.pathname });
  const news = useNews();
  if (!cfg.setupDone) return null;
  return (
    <nav className="pill" id="main-nav" aria-label="Main">
      {mainFor(cfg.config).map((t) => (
        <Link key={t.to} to={t.to} className={(t.to === "/start" ? isSetting(path) : path === t.to) ? "on" : ""}>
          {t.label}
          {t.to === "/loge-update" && news ? <span className="news" role="img" aria-label="(new)" /> : null}
        </Link>
      ))}
    </nav>
  );
}

/** On a phone the steps and tabs are wider than the screen: bring the current one into view. */
function useCurrentInView(path: string, box: RefObject<HTMLElement | null>) {
  // `box` changes when a passing final test turns the steps into the settings tabs, on the same page
  // biome-ignore lint/correctness/useExhaustiveDependencies: again on every page
  useEffect(() => {
    const strip = box.current;
    if (!strip) return;
    let put = 0;
    const centre = () => {
      const at = strip.querySelector<HTMLElement>(".on, .now");
      if (at) strip.scrollLeft = at.offsetLeft - (strip.clientWidth - at.offsetWidth) / 2;
      put = strip.scrollLeft;
    };
    centre();
    // The panel's font can arrive after this and changes every width: centre again, unless the user moved the strip.
    const fontIn = () => {
      const kept = Math.min(put, strip.scrollWidth - strip.clientWidth);
      if (Math.abs(strip.scrollLeft - kept) <= 1) centre();
    };
    document.fonts.addEventListener("loadingdone", fontIn);
    return () => document.fonts.removeEventListener("loadingdone", fontIn);
  }, [path, box]);
}

/** The furthest wizard step opened in this tab (see Nav), by the wizard's full order: steps that show or hide later (Existing
 * stack) do not move it. */
let reached = 0;

/** Above the page: the wizard's steps on the first run, afterwards the settings pages while one of them is open. */
function Nav() {
  const { data: cfg } = useSuspenseQuery(configQuery);
  const path = useLocation({ select: (l) => l.pathname });
  const tabs = useRef<HTMLElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const seen = useSeen();
  useCurrentInView(path, cfg.setupDone ? tabs : list);
  if (cfg.setupDone)
    return isSetting(path) ? (
      <nav className="tabs" aria-label="Settings" ref={tabs}>
        {settingsFor(cfg.config).map((t) => (
          <Link key={t.to} to={t.to} className={path === t.to ? "on" : ""}>
            {t.label}
          </Link>
        ))}
      </nav>
    ) : null;
  const STEPS = stepsFor(cfg.config, seen);
  const idx = STEPS.findIndex((s) => s.to === stepOf(path));
  // Every step reached so far can be opened again, also the ones after the current page: someone who looks at Sources
  // while Apply runs must get back to Apply. Reached = saved in the config, or opened in this browser tab.
  reached = Math.max(reached, stepOrder(path), stepOrder(cfg.step));
  return (
    <ol className="steps" aria-label="Setup steps" ref={list}>
      {STEPS.map((s, i) => (
        <li
          key={s.to}
          className={i === idx ? "now" : stepOrder(s.to) <= reached ? "past" : ""}
          aria-current={i === idx ? "step" : undefined}
        >
          {i !== idx && stepOrder(s.to) <= reached ? <Link to={s.to}>{s.label}</Link> : <span>{s.label}</span>}
        </li>
      ))}
    </ol>
  );
}

function AppLayout() {
  return (
    <Shell
      top={
        <Suspense fallback={null}>
          <MainNav />
        </Suspense>
      }
      nav={<Nav />}
    >
      <Suspense
        fallback={
          <p className="center">
            <Spinner />
          </p>
        }
      >
        <Outlet />
      </Suspense>
      <SignInAgain />
    </Shell>
  );
}
