import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import type { CatalogTitle } from "../../../../src/player/contracts.ts";
import { useT } from "../../i18n/index.ts";
import { cn } from "../../lib/cn.ts";
import { Artwork } from "../../ui/artwork.tsx";

/** A title Seerr knows, as a poster with its action underneath (search results, suggestions). */
export function CatalogPoster({
  title,
  children,
  className,
  sub,
}: {
  title: CatalogTitle;
  /** the line below the name, in place of the year */
  sub?: string | undefined;
  children?: ReactNode;
  className?: string;
}) {
  const { t } = useT();
  const art = (
    <div
      data-title-art
      className="relative aspect-[2/3] overflow-hidden rounded-lg bg-surface-2 shadow-lg ring-1 ring-line-faint"
    >
      <Artwork
        src={title.poster ?? undefined}
        name={title.title}
        sub={title.year ? String(title.year) : null}
        kind={title.mediaType === "tv" ? "series" : "film"}
      />
    </div>
  );
  return (
    // minmax(0,1fr): a long title or button label must not widen the tile past its grid column
    <li
      className={cn(
        "grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-2 [&_.lg-btn]:w-full [&_.lg-btn]:px-2",
        className,
      )}
    >
      {title.libraryId ? (
        <Link to="/item/$id" params={{ id: title.libraryId }} className="block rounded-lg outline-offset-4">
          {art}
        </Link>
      ) : (
        art
      )}
      <div className="min-w-0">
        <p className="truncate text-sm font-semibold">{title.title}</p>
        <p className="truncate text-xs text-ink-3">
          {sub || [title.year, title.mediaType === "tv" ? t("meta.series") : null].filter(Boolean).join(" · ")}
        </p>
      </div>
      {children}
    </li>
  );
}
