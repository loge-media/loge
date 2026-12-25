import { Dialog } from "@base-ui/react/dialog";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, Smartphone, X } from "lucide-react";
import { create } from "zustand";
import { useT } from "../../i18n/index.ts";
import { api } from "../../lib/api.ts";
import { errorText } from "../../lib/errors.ts";
import { formatDate } from "../../lib/format.ts";

/** The apps this person is signed in with. The user menu asks too, and offers the dialog only when there are any. */
export const devicesQuery = queryOptions({
  queryKey: ["devices"],
  queryFn: ({ signal }) => api.devices({ signal }),
  staleTime: 60_000,
});

export const useDevicesDialog = create<{ open: boolean; setOpen: (open: boolean) => void }>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));

/** Phones and tablets signed in with Loge's app, each with a way to sign it out (a lost one, for example). */
export function DevicesDialog() {
  const tr = useT();
  const { t } = tr;
  const open = useDevicesDialog((s) => s.open);
  const setOpen = useDevicesDialog((s) => s.setOpen);
  const qc = useQueryClient();
  const devices = useQuery({ ...devicesQuery, enabled: open });
  const signOut = useMutation({
    mutationFn: api.signOutDevice,
    onSettled: () => qc.invalidateQueries({ queryKey: devicesQuery.queryKey }),
  });
  const error = signOut.error ?? devices.error;
  const list = devices.data?.devices ?? [];

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Backdrop className="lg-backdrop" />
        <Dialog.Popup className="lg-dialog lg-popover">
          <header className="flex items-start gap-4 px-6 pt-6 pb-4">
            <div className="min-w-0 flex-1">
              <Dialog.Title className="text-2xl font-bold tracking-tight">{t("devices.title")}</Dialog.Title>
              <Dialog.Description className="mt-1 text-md text-ink-2">{t("devices.lead")}</Dialog.Description>
            </div>
            <Dialog.Close className="lg-icon-btn lg-glass -mt-1 -mr-2" aria-label={t("common.close")}>
              <X aria-hidden="true" strokeWidth={1.8} />
            </Dialog.Close>
          </header>
          <div className="overflow-y-auto border-t border-line-soft px-6 pt-5 pb-7">
            {error && (
              <p role="alert" className="lg-alert mb-4">
                <CircleAlert aria-hidden="true" strokeWidth={1.8} />
                <span>{errorText(error, tr)}</span>
              </p>
            )}
            {devices.data && list.length === 0 && <p className="text-md text-ink-3">{t("devices.none")}</p>}
            <ul className="grid gap-2">
              {list.map((d) => (
                <li
                  key={d.id}
                  className="flex items-center gap-3.5 rounded-xl bg-surface-2 px-3.5 py-3 shadow-[inset_0_0_0_1px_var(--lg-line-faint)]"
                >
                  <Smartphone aria-hidden="true" className="size-5 shrink-0 text-ink-3" strokeWidth={1.8} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-md font-semibold">{d.name}</span>
                    <span className="block text-sm text-ink-3">
                      {d.current ? t("devices.current") : t("devices.lastUsed", { date: formatDate(d.lastUsedAt) })}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="lg-btn lg-btn-sm lg-btn-glass"
                    disabled={signOut.isPending}
                    aria-label={t("devices.signOutOne", { name: d.name })}
                    onClick={() => signOut.mutate(d.id)}
                  >
                    {t("user.signOut")}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
