import { create } from "zustand";

export interface Toast {
  text: string;
  action?: { label: string; run: () => void };
  /** Stays until dismissed or acted on; others fade after a few seconds. */
  sticky?: boolean;
}

interface ToastState {
  toast: Toast | null;
  show: (toast: Toast) => void;
  dismiss: () => void;
}

export const useToast = create<ToastState>((set) => ({
  toast: null,
  show: (toast) => set({ toast }),
  dismiss: () => set({ toast: null }),
}));

/** A short message from anywhere (a failed save, a done request). */
export function toast(text: string): void {
  useToast.getState().show({ text });
}
