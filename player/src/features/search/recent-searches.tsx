import { useQuery, useQueryClient } from "@tanstack/react-query";
import { History, X } from "lucide-react";
import { type MouseEvent, useState } from "react";
import { useT } from "../../i18n/index.ts";
import { toast } from "../shell/toast-store.ts";
import { forgetSearch, historyQuery } from "./history.ts";

/** What the empty search field offers. Plain buttons: Tab, a finger, a screen reader and the arrows all reach each. */
export function RecentSearches({
  user,
  onSearch,
  onEmpty,
}: {
  user: string;
  onSearch: (q: string) => void;
  /** the last one is gone, and with it what had the focus */
  onEmpty: () => void;
}) {
  const { t } = useT();
  const client = useQueryClient();
  const history = useQuery(historyQuery(user));
  const [said, setSaid] = useState("");
  const searches = history.data?.searches ?? [];

  const forget = (id: string | null, say: string) => {
    setSaid(say);
    forgetSearch(client, user, id).catch(() => {
      setSaid("");
      toast(t("search.forgetFailed"));
    });
  };
  const forgetOne = (e: MouseEvent<HTMLButtonElement>, id: string, q: string) => {
    const all = [...(e.currentTarget.closest("ul")?.querySelectorAll<HTMLElement>("[data-forget]") ?? [])];
    const at = all.indexOf(e.currentTarget);
    const next = all[at + 1] ?? all[at - 1];
    if (next) next.focus();
    else onEmpty();
    forget(id, t("search.forgotten", { q }));
  };

  return (
    <>
      <p role="status" className="sr-only">
        {said}
      </p>
      {searches.length > 0 && (
        <section aria-label={t("search.recent")} className="max-w-[640px]">
          <h2 className="mb-2 text-2xl font-bold tracking-tight">{t("search.recent")}</h2>
          <ul>
            {searches.map(({ id, q }) => (
              <li key={id} className="flex items-center gap-1 border-b border-line-faint last:border-b-0">
                <button
                  type="button"
                  onClick={() => onSearch(q)}
                  className="flex min-h-12 min-w-0 flex-1 items-center gap-3 rounded-lg px-2 text-left hover:bg-surface-2"
                >
                  <History aria-hidden="true" className="size-[18px] shrink-0 text-ink-3" strokeWidth={1.8} />
                  <span className="truncate">{q}</span>
                </button>
                <button
                  type="button"
                  data-forget
                  aria-label={t("search.forget", { q })}
                  onClick={(e) => forgetOne(e, id, q)}
                  className="grid size-11 shrink-0 place-items-center rounded-pill text-ink-3 hover:bg-surface-2 hover:text-ink"
                >
                  <X aria-hidden="true" className="size-[18px]" strokeWidth={2} />
                </button>
              </li>
            ))}
          </ul>
          {/* below the list: the first step of a remote goes to a search, not to the end of them all */}
          <button
            type="button"
            className="mt-2 min-h-11 rounded-pill px-3 text-sm font-semibold text-ink-2 hover:bg-surface-2 hover:text-ink"
            onClick={() => {
              onEmpty();
              forget(null, t("search.forgottenAll"));
            }}
          >
            {t("search.forgetAll")}
          </button>
        </section>
      )}
      {searches.length === 0 && !history.isPending && <p className="text-ink-3">{t("search.hint")}</p>}
    </>
  );
}
