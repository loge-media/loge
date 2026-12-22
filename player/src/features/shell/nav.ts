import { Film, House, Inbox, type LucideIcon, Search, Tv } from "lucide-react";
import type { Feature, PublicConfig } from "../../../../src/player/contracts.ts";
import type { MessageKey } from "../../i18n/en.ts";

export type NavPath = "/" | "/films" | "/series" | "/search" | "/requests";

export interface NavItem {
  id: string;
  to: NavPath;
  label: MessageKey;
  icon: LucideIcon;
  /** Shown only when this feature is on. */
  feature?: Feature;
  /** Sort position; plugin pages (`config.nav`) bring their own. */
  order: number;
}

const BUILT_IN: readonly NavItem[] = [
  { id: "start", to: "/", label: "nav.start", icon: House, order: 0 },
  { id: "films", to: "/films", label: "nav.films", icon: Film, feature: "films", order: 10 },
  { id: "series", to: "/series", label: "nav.series", icon: Tv, feature: "series", order: 20 },
  { id: "requests", to: "/requests", label: "nav.requests", icon: Inbox, feature: "requests", order: 80 },
  { id: "search", to: "/search", label: "nav.search", icon: Search, order: 90 },
];

/**
 * Pages a plugin adds (B2.4: music, TV, remote control), compiled into the SPA and switched on by `config.nav`. None
 * yet: an id the server sends that has no entry here is ignored.
 */
export const NAV_PAGES: Readonly<Record<string, Omit<NavItem, "id" | "order">>> = {};

/** The destinations for these settings, in order. Search is last; the desktop shows it as its own pill. */
export function navItems(config: Pick<PublicConfig, "features" | "nav">): NavItem[] {
  const items = BUILT_IN.filter((i) => !i.feature || config.features.includes(i.feature));
  for (const n of config.nav) {
    const page = NAV_PAGES[n.id];
    if (page) items.push({ ...page, id: n.id, order: n.order });
  }
  return items.sort((a, b) => a.order - b.order);
}
