import { useRouter } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { useT } from "../../i18n/index.ts";

/** To the page before, or to the start page when this one was opened directly. Loge Desktop's window has no other. */
export function BackButton() {
  const { t } = useT();
  const router = useRouter();
  const back = () => {
    if (router.history.canGoBack()) router.history.back();
    else void router.navigate({ to: "/", replace: true });
  };
  return (
    <button
      type="button"
      onClick={back}
      className="lg-btn lg-btn-sm lg-btn-glass lg-glass absolute top-[calc(var(--lg-topbar-h)+var(--lg-topbar-inset))] left-(--lg-gutter-l) z-1"
    >
      <ArrowLeft aria-hidden="true" strokeWidth={2} />
      <span>{t("player.back")}</span>
    </button>
  );
}
