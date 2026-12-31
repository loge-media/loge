// Page frame: a bar with the name and version, the main navigation (once set up) and the signed-in user.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
// the player has it: the apps take its folder as it is, and not this one
import { SOURCE_URL } from "../../../player/src/lib/source.ts";
import { apiToken, stateQuery } from "../lib/api.ts";
import { authClient } from "../lib/auth.ts";
import { docs } from "../lib/docs.ts";
import { desktop } from "../lib/edition.ts";
import { isLocal } from "../lib/host.ts";
import { useWatch } from "../lib/watch.ts";
import { WATCH } from "../lib/window-bar.ts";
import { Notice } from "./form.tsx";

/** The browser tab's title: the page, then the product. */
export function useTitle(title: string) {
  useEffect(() => {
    document.title = `${title} · Loge`;
  }, [title]);
}

/** What the last heading stood for (see usePlace). */
let lastPlace: string | undefined;

/**
 * For the heading of a page, or of a part that takes the page's place. The button that led there is gone, and the focus
 * with it, so the heading takes it: a screen reader says where one is now, and Tab goes on from there. Not on the
 * first page, where the browser starts at the top by itself.
 */
export function usePlace(place: string) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (lastPlace !== undefined && lastPlace !== place) heading.current?.focus({ preventScroll: true });
    lastPlace = place;
  }, [place]);
  return heading;
}

/** Loge Desktop: between the player and these pages. The player has the same switch at the same place. */
function Mode({ at }: { at: "watch" | "settings" }) {
  const watch = useWatch();
  return (
    <nav className="mode" id="mode" aria-label="Loge">
      <a
        href={WATCH}
        aria-current={at === "watch" || undefined}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey) return;
          e.preventDefault();
          watch();
        }}
      >
        Watch
      </a>
      <Link to="/" aria-current={at === "settings" || undefined}>
        Settings
      </Link>
    </nav>
  );
}

const HIDDEN = "loge.hideUnnamedVolume";

/** /data is in a volume that a new container would not find (src/data-volume.ts). Hidden until the browser is closed. */
function UnnamedVolume() {
  const [hidden, setHidden] = useState(() => sessionStorage.getItem(HIDDEN) === "1");
  if (hidden) return null;
  return (
    <div id="unnamed-volume">
      <Notice kind="warn">
        Loge was started without <code>-v loge-data:/data</code>. Everything works, but a new Loge container would start
        empty: your settings, accounts and keys are in a volume without a name.{" "}
        <a href={docs("backup.md#settings-in-a-volume-without-a-name")} target="_blank" rel="noreferrer">
          How to move them
        </a>{" "}
        <button
          type="button"
          className="ghost"
          onClick={() => {
            sessionStorage.setItem(HIDDEN, "1");
            setHidden(true);
          }}
        >
          Hide for now
        </button>
      </Notice>
    </div>
  );
}

export function Shell(p: { children: ReactNode; top?: ReactNode; nav?: ReactNode; at?: "watch" | "settings" }) {
  const { data: s } = useQuery(stateQuery);
  const qc = useQueryClient();
  const nav = useNavigate();
  const signOut = async () => {
    await authClient.signOut();
    apiToken.set(null);
    qc.clear();
    await nav({ to: "/login" });
  };
  return (
    <>
      <header data-window-bar>
        <div className="side">
          <span className="logo">
            <span className="mark" />
            Loge
          </span>
          {desktop ? (
            s?.user && s.setupDone && <Mode at={p.at ?? "settings"} />
          ) : (
            <span className="version">{s?.version ?? ""}</span>
          )}
        </div>
        {p.top}
        <div className="side end">
          {/* the desktop has one account, which the launcher signs in: nobody to name, and no way back in after "Sign out" */}
          {desktop ? (
            <span className="version">{s?.version ?? ""}</span>
          ) : s?.user ? (
            <>
              <span className="avatar" title={s.user}>
                {s.user.slice(0, 1)}
              </span>
              <span className="muted who">{s.user}</span>
              <button type="button" className="ghost" onClick={signOut}>
                Sign out
              </button>
            </>
          ) : null}
        </div>
      </header>
      <main>
        {s?.internet && location.protocol === "http:" && !isLocal(location.hostname) ? (
          <div id="plain-http">
            <Notice kind="warn">
              This page is not encrypted, and this server is on the internet. Others on the way can read your password
              here and take over your session. If the panel has an https address, use that one. If not, set one up under
              Access: your own domain, or Tailscale. Until then you can reach the panel through SSH:{" "}
              <code>
                ssh -L 8080:localhost:{location.port || "80"} {location.hostname}
              </code>
              , then open http://localhost:8080.
            </Notice>
          </div>
        ) : null}
        {s?.unnamedVolume ? <UnnamedVolume /> : null}
        {p.nav}
        {p.children}
      </main>
      <footer>
        <a href={SOURCE_URL} target="_blank" rel="noreferrer">
          Source code of this version (AGPL-3.0)
        </a>
      </footer>
    </>
  );
}

/** The bar without anything that asks the server: for pages that show when it does not answer. */
export function Bare(p: { children: ReactNode }) {
  return (
    <>
      <header data-window-bar>
        <span className="logo">
          <span className="mark" />
          Loge
        </span>
      </header>
      <main>{p.children}</main>
    </>
  );
}

/** A page of its own around one card, under the brand mark: the way in (setup, sign-in) and dead ends. */
export function Gate(p: { title: string; children: ReactNode; onSubmit?: (e: React.FormEvent) => void }) {
  useTitle(p.title);
  const heading = usePlace(`gate ${p.title}`);
  const inner = (
    <>
      <span className="mark" />
      <h1 ref={heading} tabIndex={-1}>
        {p.title}
      </h1>
      {p.children}
    </>
  );
  return (
    <div className="gate">
      {p.onSubmit ? (
        <form className="card" onSubmit={p.onSubmit}>
          {inner}
        </form>
      ) : (
        <section className="card">{inner}</section>
      )}
    </div>
  );
}
