import { Search } from "lucide-react";
import { type KeyboardEvent, type Ref, useEffect, useId, useState } from "react";
import type { Suggestion } from "../../../../src/player/contracts.ts";
import { useT } from "../../i18n/index.ts";
import { cn } from "../../lib/cn.ts";
import { sized, srcSet } from "../../lib/image.ts";
import { isTouch } from "../../lib/touch.ts";
import { Artwork } from "../../ui/artwork.tsx";
import { isBack } from "../player/remote.ts";
import { MIN_TYPED, optionKey, useSuggestedTitles } from "./suggestions.ts";

/** The first row, "Search for …". The others are named after their title. */
const SEARCH = "search";

/**
 * The search field with its suggestions: a combobox with a list, as the ARIA guide describes it. The focus stays in the
 * field; the arrows go through the list, Enter takes the marked row or searches for the text, Escape closes.
 */
export function SearchField({
  user,
  text,
  shown,
  outside,
  inputRef,
  onText,
  onClosed,
  onSearch,
  onPick,
  onDown,
}: {
  user: string;
  text: string;
  /** what the results below are for */
  shown: string;
  /** there is a catalogue beside the library */
  outside: boolean;
  inputRef: Ref<HTMLInputElement>;
  onText: (text: string) => void;
  /** the list is out of the way: the results can be seen now */
  onClosed: () => void;
  onSearch: (q: string) => void;
  onPick: (item: Suggestion) => void;
  /** ↓ with the list closed: on to what is below; false when there is nothing */
  onDown: () => boolean;
}) {
  const { t, tn } = useT();
  const id = useId();
  const [wanted, setWanted] = useState(false);
  const [marked, setMarked] = useState<string | null>(null);
  const typed = text.trim();
  const open = wanted && typed.length >= MIN_TYPED;
  const { library, catalog, answered } = useSuggestedTitles(user, text, open, outside);
  const titles = [...library, ...catalog];
  const keys = [SEARCH, ...titles.map(optionKey)];
  // A row that is gone is not marked any more; one that moved stays it.
  const active = open && marked !== null && keys.includes(marked) ? marked : null;
  const rowId = (key: string) => `${id}-${key}`;

  useEffect(() => {
    if (active) document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [active, id]);

  const close = () => {
    if (!open) return;
    setWanted(false);
    setMarked(null);
    onClosed();
  };
  const take = (key: string | null) => {
    const title = titles.find((x) => optionKey(x) === key);
    if (!title && typed.length < MIN_TYPED) return;
    setWanted(false);
    setMarked(null);
    if (title) onPick(title);
    else onSearch(typed);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (open) {
        // through the field itself: from the last row back to what was typed
        const at = active === null ? 0 : keys.indexOf(active) + 1;
        const next = (at + (e.key === "ArrowDown" ? 1 : keys.length)) % (keys.length + 1);
        setMarked(next === 0 ? null : (keys[next - 1] ?? null));
        e.preventDefault();
      } else if (e.key === "ArrowDown") {
        if (typed.length >= MIN_TYPED && (e.altKey || typed !== shown)) {
          setWanted(true);
          e.preventDefault();
        } else if (onDown()) e.preventDefault();
      }
      return;
    }
    if (open && (e.key === "Escape" || isBack(e.nativeEvent))) {
      // Not also what the browser does with it: empty the field, or go back a page.
      e.preventDefault();
      close();
    }
  };

  const row = (key: string) => ({
    id: rowId(key),
    role: "option" as const,
    "aria-selected": active === key,
    onClick: () => take(key),
    onPointerMove: () => setMarked(key),
    className: cn(
      "flex min-h-14 cursor-pointer scroll-my-24 items-center gap-3 rounded-lg px-3 py-1.5",
      active === key && "bg-surface-3 outline-2 -outline-offset-2 outline-white",
    ),
  });

  const group = (label: string, items: Suggestion[]) =>
    items.length > 0 && (
      // biome-ignore lint/a11y/useSemanticElements: a group of options, as a listbox has them
      <div role="group" aria-label={label}>
        <p aria-hidden="true" className="px-3 pt-3 pb-1 text-xs font-semibold text-ink-3">
          {label}
        </p>
        {items.map((x) => (
          <div key={optionKey(x)} {...row(optionKey(x))}>
            <TitleRow item={x} />
          </div>
        ))}
      </div>
    );

  return (
    // biome-ignore lint/a11y/useSemanticElements: `search` is not in every television's browser
    <form
      role="search"
      className="relative mt-5 max-w-[640px]"
      onSubmit={(e) => {
        e.preventDefault();
        take(active);
      }}
    >
      <label className="lg-glass flex h-13 items-center gap-3 rounded-pill px-5 text-ink-3">
        <Search aria-hidden="true" className="size-5 shrink-0" strokeWidth={1.8} />
        <span className="sr-only">{t("search.label")}</span>
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? `${id}-list` : undefined}
          aria-activedescendant={active ? rowId(active) : undefined}
          // The browser would remember what was typed here for everybody at this device.
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="search"
          // The page exists to type into. With a finger that begins with a tap: the keyboard would hide the last searches.
          // biome-ignore lint/a11y/noAutofocus: see above
          autoFocus={!isTouch()}
          value={text}
          maxLength={200}
          onChange={(e) => {
            onText(e.target.value);
            setWanted(true);
            setMarked(null);
          }}
          onClick={() => setWanted(true)}
          onKeyDown={onKeyDown}
          // Another window in front takes the focus only for a while.
          onBlur={(e) => document.activeElement !== e.currentTarget && close()}
          placeholder={t("search.placeholder")}
          className="min-w-0 flex-1 bg-transparent text-[1rem] text-ink outline-none placeholder:text-ink-3"
        />
      </label>
      <p role="status" className="sr-only">
        {open && answered ? tn("search.suggestionCount", titles.length) : ""}
      </p>
      {open && (
        <div
          id={`${id}-list`}
          role="listbox"
          tabIndex={-1}
          aria-label={t("search.suggestions")}
          className="lg-popover absolute inset-x-0 top-full mt-2 rounded-2xl p-1.5"
          // The field keeps the focus, and a phone its keyboard.
          onMouseDown={(e) => e.preventDefault()}
        >
          <div {...row(SEARCH)}>
            <span className="grid w-8 shrink-0 place-items-center text-ink-3">
              <Search aria-hidden="true" className="size-[18px]" strokeWidth={1.8} />
            </span>
            <span className="truncate font-semibold">{t("search.for", { q: typed })}</span>
          </div>
          {group(t("search.library"), library)}
          {group(t(catalog[0]?.request ? "search.notInLibrary" : "search.catalog"), catalog)}
        </div>
      )}
    </form>
  );
}

function TitleRow({ item }: { item: Suggestion }) {
  const { t } = useT();
  return (
    <>
      <span className="relative aspect-[2/3] w-8 shrink-0 overflow-hidden rounded-xs bg-surface-2">
        <Artwork
          src={sized(item.poster, 64)}
          srcSet={srcSet(item.poster, [32, 64, 96])}
          sizes="32px"
          name=""
          kind={item.kind === "Series" ? "series" : "film"}
        />
      </span>
      <span className="min-w-0">
        <span className="block truncate font-semibold">{item.name}</span>
        <span className="block truncate text-xs text-ink-3">
          {[item.year, item.kind === "Series" ? t("meta.series") : null].filter(Boolean).join(" · ")}
        </span>
      </span>
    </>
  );
}
