import type { ReactNode } from "react";
import { cn } from "../lib/cn.ts";

/** Title block for pages without a hero; clears the fixed top bar. */
export function PageHeader({
  title,
  children,
  className,
}: {
  title: string;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <header
      className={cn(
        "relative isolate pr-(--lg-gutter-r) pl-(--lg-gutter-l) pt-[calc(68px+env(safe-area-inset-top)+12px)] pb-[clamp(20px,3vw,32px)] md:pt-[calc(var(--lg-topbar-h)+16px)]",
        className,
      )}
    >
      <div aria-hidden="true" className="lg-page-glow" />
      <h1 className="text-4xl font-heavy tracking-tight">{title}</h1>
      {children}
    </header>
  );
}
