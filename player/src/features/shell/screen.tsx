import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Wordmark } from "../../ui/brand-mark.tsx";
import { WindowMode } from "./window-mode.tsx";

/** A page of its own with the name on top: errors, 404, "still setting up", the sign-in hand-off. */
export function Screen({
  icon: Icon,
  eyebrow,
  title,
  children,
  actions,
}: {
  icon?: LucideIcon;
  eyebrow?: string;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="lg-screen-bar" data-window-bar>
        <Wordmark />
        <WindowMode />
      </header>
      <main
        id="main"
        tabIndex={-1}
        className="grid flex-1 place-items-center pr-(--lg-gutter-r) pb-[12vh] pl-(--lg-gutter-l) text-center outline-none"
      >
        <div className="flex max-w-[46ch] flex-col items-center">
          {Icon && (
            <span className="lg-empty-icon lg-glass mb-5">
              <Icon aria-hidden="true" strokeWidth={1.8} />
            </span>
          )}
          {eyebrow && <p className="lg-eyebrow mb-3">{eyebrow}</p>}
          <h1 className="text-3xl font-bold tracking-tight text-balance">{title}</h1>
          {children && <div className="mt-2.5 text-base leading-relaxed text-pretty text-ink-2">{children}</div>}
          {actions && (
            <div data-start className="mt-7 flex flex-wrap justify-center gap-2.5">
              {actions}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
