import { X } from "lucide-react";
import { useEffect } from "react";
import { useT } from "../../i18n/index.ts";
import { useToast } from "./toast-store.ts";

const AUTO_DISMISS_MS = 5_000;

export function Toaster() {
  const { t } = useT();
  const current = useToast((s) => s.toast);
  const dismiss = useToast((s) => s.dismiss);

  useEffect(() => {
    if (!current || current.sticky) return;
    const timer = setTimeout(dismiss, AUTO_DISMISS_MS);
    return () => clearTimeout(timer);
  }, [current, dismiss]);

  return (
    <div aria-live="polite" aria-atomic="true">
      {current && (
        <div className="lg-toast lg-popover" role="status">
          <span className="min-w-0 py-1.5 text-pretty">{current.text}</span>
          {current.action && (
            <button
              type="button"
              className="lg-btn lg-btn-primary lg-btn-sm h-9 shadow-none"
              onClick={() => {
                dismiss();
                current.action?.run();
              }}
            >
              {current.action.label}
            </button>
          )}
          <button
            type="button"
            className="lg-icon-btn size-9 hover:bg-surface-5"
            aria-label={t("common.close")}
            onClick={dismiss}
          >
            <X aria-hidden="true" strokeWidth={1.8} />
          </button>
        </div>
      )}
    </div>
  );
}
