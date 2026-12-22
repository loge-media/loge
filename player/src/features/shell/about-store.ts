import { create } from "zustand";

/** The About dialog opens from the user menu, so its state lives outside it (the menu closes first). */
export const useAboutDialog = create<{ open: boolean; setOpen: (open: boolean) => void }>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));
