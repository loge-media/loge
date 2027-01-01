import { LoaderCircle, RotateCw } from "lucide-react";
import { useEffect, useState } from "react";
import { panelUrl } from "../../../../web/src/lib/edition.ts";
import { WATCH } from "../../../../web/src/lib/window-bar.ts";
import { useT } from "../../i18n/index.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";
import { Screen } from "../shell/screen.tsx";
import { safeRedirect } from "./session.ts";

const BACK = "loge.signin.back";
const AT = "loge.signin.at";
/** A session that is lost again this soon would send the browser in circles. */
const AGAIN_MS = 20_000;

/** Where the browser was before the panel signed it in again; asked for once. */
export function signInBack(): string | undefined {
  const back = safeRedirect(sessionStorage.getItem(BACK));
  sessionStorage.removeItem(BACK);
  return back;
}

/** Loge Desktop has no passwords: the panel signs the browser in, and sends it back with a one-time code. */
export function DesktopSignIn({ back }: { back: string | undefined }) {
  const { t } = useT();
  useDocumentTitle(t("login.submit"));
  const [stuck, setStuck] = useState(() => Date.now() - Number(sessionStorage.getItem(AT)) < AGAIN_MS);
  useEffect(() => {
    if (stuck) return;
    sessionStorage.setItem(AT, String(Date.now()));
    if (back) sessionStorage.setItem(BACK, back);
    window.location.replace(`${panelUrl}${WATCH}`);
  }, [stuck, back]);
  if (!stuck)
    return (
      <Screen title={t("handoff.title")}>
        <LoaderCircle aria-hidden="true" className="mx-auto size-6 animate-spin motion-reduce:animate-none" />
      </Screen>
    );
  return (
    <Screen
      title={t("desktop.signedOut")}
      actions={
        <button type="button" className="lg-btn lg-btn-primary" onClick={() => setStuck(false)}>
          <RotateCw aria-hidden="true" strokeWidth={2} />
          {t("common.retry")}
        </button>
      }
    >
      {t("desktop.signedOutBody")}
    </Screen>
  );
}
