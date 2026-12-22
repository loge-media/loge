// A word with a small (i) after it that explains it (web/src/lib/terms.ts). The button opens the note by click, touch or
// Enter/Space and closes it again, with Escape or by pressing anywhere else; with a mouse, resting on the button opens it too.
// The note sits above the page (in <body>, so no card clips it and no label around the word reacts to it), next to the
// button and inside the screen; a live region reads it out.
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { TERMS, type TermId } from "../lib/terms.ts";

const GAP = 8;
const EDGE = 12;

export function Term(p: { id: TermId; children?: ReactNode }) {
  const t = TERMS[p.id];
  const [open, setOpen] = useState<false | "click" | "hover">(false);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const noteId = useId();

  // next to the button, inside the screen; above it when there is no room below
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const b = btn.current?.getBoundingClientRect();
      const el = pop.current;
      if (!b || !el) return;
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const left = Math.max(EDGE, Math.min(b.left + b.width / 2 - w / 2, innerWidth - w - EDGE));
      const below = b.bottom + GAP;
      // below; above when only that fits; otherwise as far up as it must go (a long note scrolls inside, see .term-pop)
      const top =
        below + h <= innerHeight - EDGE
          ? below
          : b.top - GAP - h >= EDGE
            ? b.top - GAP - h
            : Math.max(EDGE, innerHeight - EDGE - h);
      el.style.setProperty("left", `${Math.round(left)}px`);
      el.style.setProperty("top", `${Math.round(top)}px`);
    };
    place();
    addEventListener("scroll", place, true);
    addEventListener("resize", place);
    return () => {
      removeEventListener("scroll", place, true);
      removeEventListener("resize", place);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      const at = e.target as Node;
      if (!btn.current?.contains(at) && !pop.current?.contains(at)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setOpen(false);
      btn.current?.focus();
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const hover = (on: boolean) => (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen((o) => (on ? o || "hover" : o === "hover" ? false : o)), on ? 350 : 200);
  };

  return (
    <>
      {p.children}
      <button
        ref={btn}
        type="button"
        className="term-btn"
        aria-label={`What is “${t.title}”?`}
        aria-expanded={!!open}
        aria-describedby={open ? noteId : undefined}
        onClick={(e) => {
          // inside a <label>: explain, do not tick what the label belongs to
          e.preventDefault();
          clearTimeout(timer.current);
          setOpen((o) => (o === "click" ? false : "click"));
        }}
        onBlur={(e) => {
          if (open && !pop.current?.contains(e.relatedTarget as Node)) setOpen(false);
        }}
        onPointerEnter={hover(true)}
        onPointerLeave={hover(false)}
      >
        <span aria-hidden="true">i</span>
      </button>
      <span className="sr-only" role="status">
        {open ? `${t.title}: ${t.text}` : ""}
      </span>
      {open
        ? createPortal(
            <span
              ref={pop}
              id={noteId}
              role="tooltip"
              className="term-pop"
              onPointerEnter={hover(true)}
              onPointerLeave={hover(false)}
            >
              <b>{t.title}</b>
              {t.text}
            </span>,
            document.body,
          )
        : null}
    </>
  );
}
