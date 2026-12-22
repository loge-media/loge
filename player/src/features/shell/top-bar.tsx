import { Link } from "@tanstack/react-router";
import { Search } from "lucide-react";
import type { Me } from "../../../../src/player/contracts.ts";
import { useT } from "../../i18n/index.ts";
import { useScrolled } from "../../lib/use-scrolled.ts";
import { Wordmark } from "../../ui/brand-mark.tsx";
import { useConfig } from "./config.ts";
import { navItems } from "./nav.ts";
import { UserMenu } from "./user-menu.tsx";
import { WindowMode } from "./window-mode.tsx";

export function TopBar({ me }: { me: Me }) {
  const { t } = useT();
  const scrolled = useScrolled();
  const items = navItems(useConfig()).filter((i) => i.to !== "/search");

  return (
    <header className="lg-topbar" data-window-bar data-scrolled={scrolled || undefined}>
      <div className="lg-topbar-grid">
        <div className="flex items-center gap-4 justify-self-start">
          <Link to="/" aria-label={t("nav.home")} className="flex items-center rounded-md">
            <Wordmark className="max-md:text-[19px]" />
          </Link>
          <WindowMode />
        </div>

        <nav aria-label={t("nav.main")} className="lg-glass hidden gap-0.5 rounded-pill p-1 md:flex">
          {items.map((item) => (
            <Link
              key={item.id}
              to={item.to}
              activeOptions={{ exact: item.to === "/" }}
              className="lg-nav-link max-lg:px-3"
            >
              {t(item.label)}
            </Link>
          ))}
        </nav>

        <div className="flex items-center justify-self-end gap-2.5">
          <Link
            to="/search"
            aria-label={t("nav.searchLabel")}
            aria-keyshortcuts="Control+K Meta+K"
            className="lg-search-pill lg-glass whitespace-nowrap max-xl:w-(--lg-control-h-sm) max-xl:justify-center max-xl:p-0"
          >
            <Search aria-hidden="true" className="size-[17px]" strokeWidth={1.8} />
            <span className="hidden pr-2 xl:inline">{t("search.placeholder")}</span>
          </Link>
          <UserMenu me={me} />
        </div>
      </div>
    </header>
  );
}
