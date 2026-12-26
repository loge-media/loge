import { Dialog } from "@base-ui/react/dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, Trash2 } from "lucide-react";
import { useState } from "react";
import { useT } from "../../i18n/index.ts";
import { api } from "../../lib/api.ts";
import { errorText } from "../../lib/errors.ts";
import { useToast } from "../shell/toast-store.ts";

/** Deletes one's own history, after asking. */
export function ClearHistory() {
  const tr = useT();
  const { t } = tr;
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const clear = useMutation({
    mutationFn: api.clearHistory,
    onSuccess: async () => {
      await qc.resetQueries({ queryKey: ["home", "history"] });
      setOpen(false);
      useToast.getState().show({ text: t("history.cleared") });
    },
  });
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(o) => {
        clear.reset();
        setOpen(o);
      }}
    >
      <Dialog.Trigger className="lg-btn lg-btn-sm lg-btn-glass lg-glass">
        <Trash2 aria-hidden="true" strokeWidth={1.8} />
        {t("history.clear")}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="lg-backdrop" />
        <Dialog.Popup className="lg-dialog lg-popover">
          <div className="grid gap-3 overflow-y-auto px-6 py-6">
            <Dialog.Title className="text-2xl font-bold tracking-tight">{t("history.clearTitle")}</Dialog.Title>
            <Dialog.Description className="text-md text-pretty text-ink-2">{t("history.clearBody")}</Dialog.Description>
            {clear.error && (
              <p role="alert" className="lg-alert">
                <CircleAlert aria-hidden="true" strokeWidth={1.8} />
                <span>{errorText(clear.error, tr)}</span>
              </p>
            )}
            <div className="mt-2 flex flex-wrap justify-end gap-2">
              <Dialog.Close className="lg-btn lg-btn-glass">{t("common.cancel")}</Dialog.Close>
              <button
                type="button"
                className="lg-btn lg-btn-primary"
                disabled={clear.isPending}
                onClick={() => clear.mutate()}
              >
                {t("history.clearConfirm")}
              </button>
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
