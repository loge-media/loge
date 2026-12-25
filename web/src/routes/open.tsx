// Loge Desktop: the launcher opens this page with a one-time ticket, which becomes the session. No password is asked for.
// With "to=watch" it goes on to the player once that is up; until then it says what it waits for. The player sends the
// browser back here when it has no session (any more). After a new version of Loge Desktop did not work and the one
// before it came back by itself, it says so once, before anything else (#84).
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { api, apiToken, call, errText, stateQuery } from "../lib/api.ts";
import { desktop, inWindow } from "../lib/edition.ts";
import { tellPlayer, type Updates, updatesQuery } from "../lib/updates.ts";
import { useWatch, wasAsked } from "../lib/watch.ts";
import { Notice, Spinner } from "../ui/form.tsx";
import { Gate, Shell } from "../ui/shell.tsx";

export const Route = createFileRoute("/open")({ component: OpenAgain });

/** The ticket works once; React's strict mode runs effects twice in development. */
const redeemed = new Map<string, Promise<string | null>>();
function redeem(ticket: string | null): Promise<string | null> {
  // "Watch" comes without one, signed in already
  if (!ticket) return Promise.resolve(apiToken.get());
  const r =
    redeemed.get(ticket) ?? call(api.desktop.session.$post({ json: { ticket } })).then(({ apiToken: t }) => t ?? null);
  redeemed.set(ticket, r);
  return r;
}

const WAIT_MS = 120_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** "Watch" pressed on this very page asks anew. On the way to another page this one stays as it is until that is there. */
function OpenAgain() {
  const now = useLocation({ select: (l) => (l.pathname === "/open" ? l.state.key : undefined) });
  const [key, setKey] = useState(now);
  if (now && now !== key) setKey(now);
  return <Open key={key} />;
}

type Back = NonNullable<Updates["last"]>;

function Open() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const watch = useWatch();
  const [err, setErr] = useState<{ text: string; ticket: boolean } | null>(null);
  const [waits, setWaits] = useState("");
  const [ask, setAsk] = useState(false);
  /** the way back that was not seen yet, and how to go on once it is */
  const [back, setBack] = useState<Back | null>(null);
  const seen = useRef<() => void>(() => {});
  const [asked] = useState(() => {
    const q = new URLSearchParams(location.hash.slice(1));
    const ticket = q.get("ticket");
    // On to the player only with a ticket, which only the launcher has, in Loge's window, where no other site can send
    // one, or by a click in the panel. Without, any page could send a browser that is signed in here on to a sign-in.
    const mine = wasAsked() || ticket !== null || inWindow;
    return { ticket, watch: q.get("to") === "watch", mine };
  });
  useEffect(() => {
    let gone = false;
    history.replaceState(history.state, "", location.pathname);
    (async () => {
      let ticket = true;
      try {
        apiToken.set(await redeem(asked.ticket));
        ticket = false;
        // the bar asked for the state before there was a session: that answer must not count, however late it comes
        await qc.cancelQueries();
        await qc.invalidateQueries();
        // before the setup is done there is nothing to watch
        const s = await qc.fetchQuery(stateQuery);
        const u = desktop && s.user ? await qc.fetchQuery(updatesQuery).catch(() => undefined) : undefined;
        if (u?.last?.result === "reverted") {
          const last = u.last;
          await new Promise<void>((done) => {
            seen.current = done;
            if (!gone) setBack(last);
          });
          if (gone) return;
          setBack(null);
          // once: shown is seen, also when telling the panel so fails now
          await call(api.desktop.updates.seen.$post()).then(
            (i) => qc.setQueryData(updatesQuery.queryKey, i),
            () => {},
          );
        }
        if (!asked.watch || !s.user || !s.setupDone) return gone || (await nav({ to: "/", replace: true }));
        if (!asked.mine) return setAsk(true);
        // nice to know, and no reason to wait or to fail
        void qc.fetchQuery(updatesQuery).then(tellPlayer, () => {});
        for (const end = Date.now() + WAIT_MS; !gone; await sleep(1000)) {
          const r = await call(api.desktop.watch.$post());
          if (gone) return;
          if ("url" in r) return location.replace(r.url);
          setWaits(r.waits);
          if (Date.now() > end) throw new Error(`${r.waits}. This takes longer than it should.`);
        }
      } catch (e) {
        if (!gone) setErr({ text: errText(e), ticket });
      }
    })();
    return () => {
      gone = true;
    };
  }, [qc, nav, asked]);
  return (
    <Shell at="watch">
      <Gate
        title={
          err
            ? err.ticket
              ? "Open Loge again"
              : "The player does not open"
            : back
              ? `Loge ${back.to} did not work here`
              : ask
                ? "Watch"
                : "Opening Loge"
        }
      >
        {back && !err ? (
          <div id="went-back">
            <Notice kind="warn">
              Loge {back.from} is back, with your settings and data as they were before
              {back.reason ? ` (${back.reason})` : ""}.
            </Notice>
            <p>
              Loge does not install {back.to} again by itself. Under Settings, Updates you can try it once more, or wait
              for a newer version.
            </p>
            <button type="button" className="primary" onClick={() => seen.current()}>
              OK
            </button>
          </div>
        ) : err ? (
          <>
            <Notice kind="error">{err.text}</Notice>
            {err.ticket ? (
              <p>Start Loge from your applications: it opens this page signed in.</p>
            ) : (
              <>
                <p>Under Settings, Services shows what is running, and Apply sets everything up again.</p>
                <button type="button" className="primary" onClick={watch}>
                  Try again
                </button>
              </>
            )}
          </>
        ) : ask ? (
          <>
            <p>Your films and series are in Loge's player.</p>
            <button type="button" className="primary" id="go-watch" onClick={watch}>
              Open the player
            </button>
          </>
        ) : (
          <p role="status">
            <Spinner /> {waits ? `${waits}…` : "One moment…"}
          </p>
        )}
      </Gate>
    </Shell>
  );
}
