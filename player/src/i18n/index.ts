// The app's language: a per-device choice (kept in localStorage), else the browser's, else the household's setting
// from `/api/config`. Components read sentences through `useT()`, which re-renders on a switch.
import { create } from "zustand";
import type { UiLanguage } from "../../../src/player/contracts.ts";
import { readStored, writeStored } from "../lib/storage.ts";
import { browserLanguages, browserLocale } from "./locale.ts";
import { pickUiLanguage, type Translator, translator } from "./translate.ts";

const KEY = "loge-player-ui-language";

export { browserLocale } from "./locale.ts";

interface LanguageState {
  override: UiLanguage | null;
  household: UiLanguage;
  tr: Translator;
  setOverride: (lang: UiLanguage | null) => void;
  setHousehold: (lang: UiLanguage) => void;
}

function make(override: UiLanguage | null, household: UiLanguage): Translator {
  const lang = pickUiLanguage(override, browserLanguages(), household);
  document.documentElement.lang = lang;
  return translator(lang, browserLocale());
}

const stored = readStored(KEY);
const initialOverride: UiLanguage | null = stored === "en" || stored === "de" ? stored : null;

export const useLanguage = create<LanguageState>((set, get) => ({
  override: initialOverride,
  household: "en",
  tr: make(initialOverride, "en"),
  setOverride: (lang) => {
    writeStored(KEY, lang);
    set({ override: lang, tr: make(lang, get().household) });
  },
  setHousehold: (lang) => {
    if (lang === get().household) return;
    set({ household: lang, tr: make(get().override, lang) });
  },
}));

export function useT(): Translator {
  return useLanguage((s) => s.tr);
}

/** For code outside React (toasts from mutations, the document title). */
export function currentT(): Translator {
  return useLanguage.getState().tr;
}

export type { MessageKey } from "./en.ts";
