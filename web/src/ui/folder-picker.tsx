// Folder picker: a modal with a typed path that completes from the folders that exist (on this host or on a NAS share).
// Keys: ↓/↑ choose a folder, Tab or Enter opens it, Enter on a path picks it, Ctrl+Enter picks at once, Alt+↑ goes up,
// Esc closes.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type KeyboardEvent, type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { errText } from "../lib/api.ts";
import { Notice, Spinner } from "./form.tsx";
import { Icon } from "./icon.tsx";

export interface Listing {
  path: string;
  exists: boolean;
  dirs: string[];
  owner?: { uid: number; gid: number; mode: string };
  free?: string;
}

/** "/a//b/" → "/a/b"; "" → "/" */
export const normPath = (p: string) => `/${p}`.replace(/\/+/g, "/").replace(/(.)\/$/, "$1");
const slash = (p: string) => (p === "/" ? "/" : `${p}/`);
const child = (dir: string, name: string) => `${dir === "/" ? "" : dir}/${name}`;
const parent = (dir: string) => dir.replace(/\/[^/]*$/, "") || "/";

export function FolderPicker(p: {
  title: string;
  start: string;
  /** cache key of the listings: one per place (this host, a share with its login) */
  source: string;
  list: (path: string) => Promise<Listing>;
  onPick: (path: string, listing: Listing | undefined) => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const ids = useId();
  const qc = useQueryClient();
  const [text, setText] = useState(() => slash(normPath(p.start || "/")));
  const [sel, setSel] = useState(-1);

  const cut = text.lastIndexOf("/");
  const dir = normPath(text.slice(0, cut + 1));
  const prefix = text.slice(cut + 1);
  const opts = (path: string) => ({
    queryKey: ["folders", p.source, path],
    queryFn: () => p.list(path),
    staleTime: 30_000,
    retry: false,
  });
  const q = useQuery(opts(dir));
  const l = q.data?.path === dir ? q.data : undefined;
  const matches = l?.dirs.filter((d) => d.toLowerCase().startsWith(prefix.toLowerCase())) ?? [];
  const exact = prefix ? l?.dirs.find((d) => d === prefix) : undefined;
  const target = l?.exists ? (prefix ? child(dir, prefix) : dir) : null;
  const isNew = !!prefix && !exact;

  // a layout effect: its end runs while the dialog is still in the page. Only close() gives the focus back to the button
  // that opened it; a dialog that is just removed takes the focus along.
  useLayoutEffect(() => {
    const d = dialog.current;
    d?.showModal();
    input.current?.focus();
    return () => d?.close();
  }, []);

  const type = (v: string) => {
    setText(v);
    setSel(v.slice(v.lastIndexOf("/") + 1) ? 0 : -1);
  };
  const open = (path: string) => {
    type(slash(path));
    input.current?.focus();
  };
  const pick = async () => {
    if (!target || q.isFetching) return;
    const listing = isNew ? undefined : prefix ? await qc.fetchQuery(opts(target)).catch(() => undefined) : l;
    p.onPick(target, listing);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const n = matches.length;
    const chosen = sel >= 0 ? matches[sel] : undefined;
    if (e.key === "ArrowUp" && e.altKey) {
      e.preventDefault();
      open(parent(dir));
    } else if (e.key === "ArrowDown" && n) {
      e.preventDefault();
      setSel((sel + 1) % n);
    } else if (e.key === "ArrowUp" && n) {
      e.preventDefault();
      setSel(sel <= 0 ? n - 1 : sel - 1);
    } else if (e.key === "Tab" && !e.shiftKey && (chosen || (prefix && n))) {
      e.preventDefault();
      open(child(dir, chosen ?? matches[0] ?? ""));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (chosen && !e.ctrlKey && !e.metaKey) open(child(dir, chosen));
      else void pick();
    }
  };

  const parts = dir.split("/").filter(Boolean);
  const listId = `${ids}-list`;
  return (
    <dialog
      ref={dialog}
      className="picker"
      aria-labelledby={`${ids}-title`}
      onCancel={(e) => {
        e.preventDefault();
        p.onClose();
      }}
    >
      <h3 id={`${ids}-title`}>{p.title}</h3>
      <input
        ref={input}
        id="picker-path"
        aria-label="Path"
        className="path"
        value={text}
        onChange={(e) => type(e.target.value)}
        onKeyDown={onKey}
        role="combobox"
        aria-expanded={matches.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={sel >= 0 ? `${ids}-o${sel}` : undefined}
        autoComplete="off"
        spellCheck={false}
      />
      <div className="crumbs">
        <button type="button" className="link" onClick={() => open("/")}>
          /
        </button>
        {parts.map((x, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a path, the same name can repeat
          <button key={i} type="button" className="link" onClick={() => open(`/${parts.slice(0, i + 1).join("/")}`)}>
            {x}/
          </button>
        ))}
        {q.isFetching ? <Spinner /> : null}
      </div>
      {q.error ? <Notice kind="error">{errText(q.error)}</Notice> : null}
      {q.data && !q.data.exists ? <Notice kind="warn">{dir} does not exist.</Notice> : null}
      <div id={listId} role="listbox" className="dirs" aria-label="Folders">
        {dir !== "/" ? (
          <button type="button" className="link" tabIndex={-1} onClick={() => open(parent(dir))}>
            <Icon name="back" /> ..
          </button>
        ) : null}
        {matches.map((d, i) => (
          <button
            key={d}
            id={`${ids}-o${i}`}
            type="button"
            role="option"
            aria-selected={i === sel}
            tabIndex={-1}
            className={`link${i === sel ? " on" : ""}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => open(child(dir, d))}
          >
            <Icon name="folder" /> {d}
          </button>
        ))}
        {l?.exists && !matches.length ? (
          <span className="muted">{prefix ? `no folder starting with "${prefix}"` : "no sub-folders"}</span>
        ) : null}
      </div>
      {p.children}
      <div className="row">
        <small className="muted">
          {isNew && target
            ? `${target} does not exist yet: the test creates it.`
            : l?.owner
              ? `owner ${l.owner.uid}:${l.owner.gid}, mode ${l.owner.mode}${l.free ? `, ${l.free} free` : ""}`
              : ""}
        </small>
        <span className="grow" />
        <button type="button" onClick={p.onClose}>
          Cancel
        </button>
        <button type="button" id="pick" className="primary" disabled={!target} onClick={() => void pick()}>
          Use {target ?? "this folder"}
        </button>
      </div>
      <small className="hint">
        Type a path or pick below. ↓↑ choose, Tab/Enter open, Enter uses the typed folder, Alt+↑ goes up.
      </small>
    </dialog>
  );
}
