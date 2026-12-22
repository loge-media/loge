// Looking up and filling in sentences. Pure: tests run it under Node; the React side is in index.ts.
import type { UiLanguage } from "../../../src/player/contracts.ts";
import { de } from "./de.ts";
import { type Catalog, en, type MessageKey } from "./en.ts";

export const CATALOGS: Record<UiLanguage, Catalog> = { en, de };

export type Vars = Record<string, string | number>;

/** Keys with plural forms (`x_one`, `x_other`), named without the suffix. */
export type PluralKey = { [K in MessageKey]: K extends `${infer B}_one` ? B : never }[MessageKey];

export interface Translator {
  lang: UiLanguage;
  t: (key: MessageKey, vars?: Vars) => string;
  /** The plural form for `n` (`vars.n` is set to `n` formatted). */
  tn: (key: PluralKey, n: number, vars?: Vars) => string;
}

export function fill(text: string, vars: Vars | undefined): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (name in vars ? String(vars[name]) : whole));
}

export function translator(lang: UiLanguage, locale: string = lang): Translator {
  const catalog = CATALOGS[lang];
  const rules = new Intl.PluralRules(lang);
  const numbers = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  return {
    lang,
    t: (key, vars) => fill(catalog[key], vars),
    tn: (key, n, vars) => {
      const form = rules.select(n) === "one" ? "one" : "other";
      return fill(catalog[`${key}_${form}` as MessageKey], { ...vars, n: numbers.format(n) });
    },
  };
}

/**
 * The language the app speaks: this device's own choice, else the first browser language Loge has a catalogue for,
 * else the household's setting.
 */
export function pickUiLanguage(override: string | null, browser: readonly string[], household: UiLanguage): UiLanguage {
  if (override === "en" || override === "de") return override;
  for (const tag of browser) {
    const base = tag.toLowerCase().split("-")[0];
    if (base === "en" || base === "de") return base;
  }
  return household;
}
