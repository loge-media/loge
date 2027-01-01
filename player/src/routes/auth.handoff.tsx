import { useMutation } from "@tanstack/react-query";
import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { KeyRound, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { desktop } from "../../../web/src/lib/edition.ts";
import { signInBack } from "../features/auth/desktop-sign-in.tsx";
import { meQueryKey, profilesQuery } from "../features/auth/session.ts";
import { Screen } from "../features/shell/screen.tsx";
import { useT } from "../i18n/index.ts";
import { ApiError, api } from "../lib/api.ts";
import { errorText } from "../lib/errors.ts";
import { useDocumentTitle } from "../lib/use-document-title.ts";

/**
 * "Open" from Loge's panel (docs/player.md §0.3 D4): the panel sends the browser here with a one-time code in the
 * fragment, which never reaches a server log or a `Referer`. The code is taken out of the address at once, then
 * exchanged for the player's own session. From "Watch now" the household is asked first who is watching, and the code is
 * left to expire: it would sign in whoever set Loge up. Only where nobody can be picked is it used. That it was "Watch now"
 * stays in the address: a page loaded anew has no code any more, but can still ask.
 */
export const Route = createFileRoute("/auth/handoff")({
  component: Handoff,
});

const CODE = /^[A-Za-z0-9_-]{32,128}$/;

function readCode(): { code: string | null; who: boolean } {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const code = params.get("code");
  const who = params.has("who") || new URLSearchParams(window.location.search).has("who");
  // Out of the address bar and the history entry before anything else happens.
  window.history.replaceState(window.history.state, "", `${window.location.pathname}${who ? "?who=1" : ""}`);
  return { code: code && CODE.test(code) ? code : null, who };
}

/** An unknown, used or expired code: the title says it all. */
function isExpired(err: unknown): boolean {
  return err instanceof ApiError && ["unauthorized", "bad-request", "not-found"].includes(err.code);
}

function Handoff() {
  const tr = useT();
  const { t } = tr;
  useDocumentTitle(t("handoff.title"));
  const router = useRouter();
  const { queryClient } = Route.useRouteContext();
  const started = useRef(false);
  const [missing, setMissing] = useState(false);
  const ask = () => void router.navigate({ to: "/login", search: { who: true }, replace: true });
  const exchange = useMutation({
    mutationFn: async ({ code, who }: { code: string; who: boolean }) => {
      // without an answer as without profiles: signed in as before
      const people = who ? await queryClient.fetchQuery(profilesQuery).catch(() => null) : null;
      return people?.profiles.length ? null : api.handoff(code);
    },
    onSuccess: (me) => {
      if (!me) return ask();
      queryClient.setQueryData(meQueryKey, me);
      void router.navigate({ href: (desktop && signInBack()) || "/", replace: true });
    },
  });

  // The code works once: StrictMode's second effect run must not send it again.
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const { code, who } = readCode();
    if (code) exchange.mutate({ code, who });
    else if (who) ask();
    else setMissing(true);
  });

  if (!missing && !exchange.isError) {
    return (
      <Screen title={t("handoff.title")}>
        <LoaderCircle aria-hidden="true" className="mx-auto size-6 animate-spin motion-reduce:animate-none" />
      </Screen>
    );
  }
  return (
    <Screen
      icon={KeyRound}
      title={missing ? t("handoff.missing") : t("handoff.failed")}
      actions={
        <Link to="/login" className="lg-btn lg-btn-primary">
          {t(desktop ? "common.retry" : "handoff.toLogin")}
        </Link>
      }
    >
      {exchange.error && !isExpired(exchange.error) ? errorText(exchange.error, tr) : null}
    </Screen>
  );
}
