import { type LucideIcon, RotateCw } from "lucide-react";
import type { ReactNode } from "react";
import { useT } from "../i18n/index.ts";
import { cn } from "../lib/cn.ts";
import { moodBackground } from "./poster-wall.tsx";

export type GhostShape = "poster" | "landscape" | "square";

const SHAPE_CLASS: Record<GhostShape, string> = {
  poster: "aspect-[2/3]",
  landscape: "aspect-video",
  square: "aspect-square",
};

const GRID_CLASS: Record<GhostShape, string> = {
  poster: "grid-cols-[repeat(auto-fill,minmax(var(--lg-poster-width),1fr))]",
  landscape: "grid-cols-[repeat(auto-fill,minmax(clamp(220px,24vw,320px),1fr))]",
  square: "grid-cols-[repeat(auto-fill,minmax(clamp(100px,13vw,180px),1fr))]",
};

const ROW_CLASS: Record<GhostShape, string> = {
  poster: "auto-cols-(--lg-poster-width)",
  landscape: "auto-cols-[clamp(240px,26vw,340px)]",
  square: "auto-cols-[clamp(132px,12vw,172px)]",
};

/** Faint tiles in the shape of the content that will live here. Decorative only. */
export function GhostTiles({
  shape,
  count,
  layout = "grid",
  tint,
  className,
}: {
  shape: GhostShape;
  count: number;
  /** "row": one horizontal rail, as on Start. */
  layout?: "grid" | "row";
  /** 0–1: how strongly the tiles take the poster-wall colours. */
  tint?: number;
  className?: string;
}) {
  const layoutClass = layout === "row" ? cn("grid-flow-col overflow-hidden", ROW_CLASS[shape]) : GRID_CLASS[shape];
  return (
    <div aria-hidden="true" className={cn("grid gap-(--lg-card-gap)", layoutClass, className)}>
      {Array.from({ length: count }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static decorative tiles
        <div key={i} className="grid gap-2.5">
          <div
            className={cn("lg-ghost", SHAPE_CLASS[shape], shape === "square" && "rounded-lg")}
            style={tint ? { background: moodBackground(i + count, 1, 1 - tint) } : undefined}
          />
          <div className="grid gap-1.5">
            <span className="lg-ghost block h-2.5 w-3/4 rounded-xs" />
            <span className="lg-ghost block h-2 w-1/2 rounded-xs" />
          </div>
        </div>
      ))}
    </div>
  );
}

export interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  children: ReactNode;
  shape: GhostShape;
  className?: string;
}

/** A page that has no content yet: a calm message over a fading grid of what is coming. */
export function EmptyState({ icon: Icon, title, children, shape, className }: EmptyStateProps) {
  return (
    <section data-empty className={cn("relative isolate overflow-x-clip", className)}>
      <GhostTiles
        shape={shape}
        count={shape === "landscape" ? 8 : 16}
        className="lg-fade-down max-h-[min(62vh,620px)] overflow-hidden"
      />
      <div className="lg-empty-message absolute inset-x-0 top-[clamp(40px,9vh,110px)] mx-auto flex w-fit max-w-full flex-col items-center px-6 text-center">
        <span className="lg-empty-icon lg-glass">
          <Icon aria-hidden="true" strokeWidth={1.8} />
        </span>
        <h2 className="mt-5 text-2xl font-bold tracking-tight text-balance">{title}</h2>
        <div className="mt-2.5 max-w-[46ch] text-base leading-relaxed text-pretty text-ink-2">{children}</div>
      </div>
    </section>
  );
}

/** In place of what could not be loaded: what is wrong, and a button to ask again. */
export function Failed({
  children,
  onRetry,
  className,
}: {
  children: ReactNode;
  onRetry: () => void;
  className?: string;
}) {
  const { t } = useT();
  return (
    <div className={cn("grid justify-items-start gap-4 text-ink-3", className)}>
      <p role="alert">{children}</p>
      <button type="button" data-start className="lg-btn lg-btn-sm lg-btn-glass lg-glass" onClick={onRetry}>
        <RotateCw aria-hidden="true" strokeWidth={2} />
        {t("common.retry")}
      </button>
    </div>
  );
}
