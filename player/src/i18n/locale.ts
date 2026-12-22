// The browser's languages, without the app's language store: number and date formatting (and Node tests) need only
// this.

export function browserLanguages(): readonly string[] {
  return navigator.languages?.length ? navigator.languages : [navigator.language];
}

/** Dates and numbers follow the browser's locale, sentences the chosen language. */
export function browserLocale(): string {
  return browserLanguages()[0] ?? "en";
}
