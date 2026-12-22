import { cn } from "../lib/cn.ts";

/** The Loge mark: a ring in four colours (as in the panel and the favicon). Decorative. */
export function BrandMark({ className }: { className?: string }) {
  return <span aria-hidden="true" className={cn("lg-brand-mark inline-block size-[22px]", className)} />;
}

/** "Loge" next to the mark, as in the top bar. The name stays one text node. */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-[9px] text-xl font-bold tracking-tight", className)}>
      <BrandMark />
      <span>Loge</span>
    </span>
  );
}
