import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";
import type { Me } from "../../../../src/player/contracts.ts";
import { useT } from "../../i18n/index.ts";
import { DownloadDialog } from "../downloads/download-dialog.tsx";
import { DownloadsList } from "../downloads/downloads-list.tsx";
import { useCanDownload } from "../downloads/store.ts";
import { AboutDialog } from "./about-dialog.tsx";
import { DevicesDialog } from "./devices-dialog.tsx";
import { TabBar } from "./tab-bar.tsx";
import { TopBar } from "./top-bar.tsx";

export function AppShell({ me, children }: { me: Me; children: ReactNode }) {
  const { t } = useT();
  useSearchShortcut();
  const canDownload = useCanDownload();
  return (
    <div className="relative isolate min-h-dvh overflow-x-clip">
      <a
        href="#main"
        className="lg-btn lg-btn-primary lg-btn-sm fixed top-3 left-3 z-(--lg-z-toast) -translate-y-24 focus-visible:translate-y-0"
      >
        {t("common.skipToContent")}
      </a>
      <TopBar me={me} />
      <main
        id="main"
        tabIndex={-1}
        className="pb-[calc(var(--lg-tabbar-h)+env(safe-area-inset-bottom)+40px)] outline-none md:pb-28"
      >
        {children}
      </main>
      <TabBar />
      <AboutDialog />
      <DevicesDialog />
      {canDownload && (
        <>
          <DownloadDialog />
          <DownloadsList />
        </>
      )}
    </div>
  );
}

/** Cmd/Ctrl+K opens search. */
function useSearchShortcut() {
  const navigate = useNavigate();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "k" || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      e.preventDefault();
      void navigate({ to: "/search" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate]);
}
