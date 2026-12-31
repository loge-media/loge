// Loge Desktop in a browser, after "Quit Loge": the page stays open, and there is nobody left to ask.
import { useSyncExternalStore } from "react";

let stopped = false;
const listeners = new Set<() => void>();

/** Loge has said that it ends: from now on every page shows that and nothing else (routes/__root.tsx). */
export function logeStopped(): void {
  stopped = true;
  for (const tell of listeners) tell();
}

export const useStopped = () =>
  useSyncExternalStore(
    (tell) => {
      listeners.add(tell);
      return () => listeners.delete(tell);
    },
    () => stopped,
  );
