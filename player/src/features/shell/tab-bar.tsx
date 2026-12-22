import { Link } from "@tanstack/react-router";
import { useT } from "../../i18n/index.ts";
import { useConfig } from "./config.ts";
import { navItems } from "./nav.ts";

/** Phones: a glass tab bar with every destination. */
export function TabBar() {
  const { t } = useT();
  const items = navItems(useConfig());
  return (
    <nav aria-label={t("nav.main")} className="lg-tabbar md:hidden">
      {items.map(({ id, to, label, icon: Icon }) => (
        <Link key={id} to={to} activeOptions={{ exact: to === "/" }} className="lg-tab">
          <Icon aria-hidden="true" strokeWidth={1.8} />
          {t(label)}
        </Link>
      ))}
    </nav>
  );
}
