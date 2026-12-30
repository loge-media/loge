// Form pieces shared by the wizard/settings pages.
import type { ReactNode } from "react";

export function Field(p: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is passed in as a child
    <label className="field">
      <span className="label">{p.label}</span>
      {p.children}
      {p.hint ? <small className="hint">{p.hint}</small> : null}
    </label>
  );
}

export function Text(p: {
  value: string | number | undefined;
  onChange: (v: string) => void;
  type?: string;
  placeholder?: string;
  autoComplete?: string;
  id?: string;
  className?: string;
  /** the name for screen readers, where no visible label stands next to it */
  label?: string;
}) {
  return (
    <input
      id={p.id}
      className={p.className}
      aria-label={p.label}
      type={p.type ?? "text"}
      value={p.value ?? ""}
      placeholder={p.placeholder}
      autoComplete={p.autoComplete ?? "off"}
      onChange={(e) => p.onChange(e.target.value)}
    />
  );
}

export function Choice<T extends string>(p: {
  name: string;
  value: T | undefined;
  options: { value: T; label: ReactNode; hint?: ReactNode; disabled?: boolean }[];
  onChange: (v: T) => void;
  /** id of the heading that asks the question: names the group for a screen reader */
  labelledBy?: string;
  describedBy?: string;
}) {
  return (
    <div
      className="choices"
      {...(p.labelledBy ? { role: "radiogroup", "aria-labelledby": p.labelledBy } : {})}
      aria-describedby={p.describedBy}
    >
      {p.options.map((o) => (
        <label key={o.value} className={`choice${p.value === o.value ? " on" : ""}${o.disabled ? " off" : ""}`}>
          <input
            type="radio"
            name={p.name}
            value={o.value}
            checked={p.value === o.value}
            disabled={o.disabled}
            onChange={() => p.onChange(o.value)}
          />
          <span>
            <b>{o.label}</b>
            {o.hint ? <small>{o.hint}</small> : null}
          </span>
        </label>
      ))}
    </div>
  );
}

/** A message on the page. A screen reader says it when it appears: an error at once, anything else after what it reads. */
export function Notice(p: { kind?: "ok" | "warn" | "error" | "info"; children: ReactNode }) {
  return (
    <div className={`notice ${p.kind ?? "info"}`} role={p.kind === "error" ? "alert" : "status"}>
      {p.children}
    </div>
  );
}

export function Checks(p: { lines: { ok: boolean; text: string }[] }) {
  return (
    <ul className="checks">
      {p.lines.map((l, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static list
        <li key={i} className={l.ok ? "ok" : "bad"}>
          <span className="sr-only">{l.ok ? "Passed: " : "Failed: "}</span>
          {l.text}
        </li>
      ))}
    </ul>
  );
}

/** Names with their values (addresses, host names), one per line. */
export function Pairs(p: { rows: { key: string; name: string; value: ReactNode }[] }) {
  return (
    <dl className="pairs">
      {p.rows.map((r) => (
        <div key={r.key}>
          <dt>{r.name}</dt>
          <dd>{r.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export const Spinner = () => <span className="spinner" />;
