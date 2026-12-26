// A text to take along: a button that copies it, and the text itself.
import { type ReactNode, useEffect, useRef, useState } from "react";

export function CopyText(p: { id: string; text: string; label: string; children?: ReactNode }) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const box = useRef<HTMLPreElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another text has not been copied yet
  useEffect(() => setCopied(null), [p.text]);
  const copy = () =>
    (navigator.clipboard?.writeText(p.text) ?? Promise.reject(new Error("no clipboard"))).then(
      () => setCopied("yes"),
      () => {
        // no clipboard (plain HTTP on the LAN): select the text, so a long press or Ctrl+C copies it
        setCopied("no");
        const range = document.createRange();
        if (box.current) range.selectNodeContents(box.current);
        getSelection()?.removeAllRanges();
        getSelection()?.addRange(range);
      },
    );
  return (
    <>
      <div className="row">
        {p.children}
        <button type="button" id={`${p.id}-copy`} onClick={copy}>
          {copied === "yes" ? "Copied" : p.label}
        </button>
        {copied === "no" ? <span className="muted">Selected: copy it with Ctrl+C or a long press.</span> : null}
      </div>
      <pre className="cmd" id={`${p.id}-text`} ref={box}>
        {p.text}
      </pre>
    </>
  );
}
