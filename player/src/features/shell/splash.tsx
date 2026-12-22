import { useT } from "../../i18n/index.ts";
import { BrandMark } from "../../ui/brand-mark.tsx";

/** Shown by the router while a route takes long, e.g. a slow first sign-in check. */
export function Splash() {
  const { t } = useT();
  return (
    <div className="grid min-h-dvh place-items-center" role="status" aria-label={t("common.loading")}>
      <BrandMark className="size-10 animate-pulse motion-reduce:animate-none" />
    </div>
  );
}
