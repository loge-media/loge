/**
 * Where the source of the running Loge is: AGPL-3.0 §13, whoever uses it over a network can get exactly that source.
 * The build says it, with the commit in the address: VITE_LOGE_SOURCE, from ci.yml through the Dockerfile's LOGE_SOURCE, and
 * from scripts/desktop/build.ts. Without it the link leads to Loge's repository.
 *
 * Whoever publishes a changed Loge, or an app around these pages, builds with the address of their own source. An app that
 * swaps modules by path can put its own in the place of this one: it exports SOURCE_URL and nothing else is asked.
 */
export const sourceUrl = (own?: string): string =>
  own && /^https:\/\//.test(own) ? own : "https://github.com/loge-media/loge";

// Vite puts the value here at build time, and only where it is written out like this.
declare global {
  interface ImportMetaEnv {
    readonly VITE_LOGE_SOURCE?: string;
  }
  interface ImportMeta {
    readonly env: ImportMetaEnv;
  }
}

export const SOURCE_URL = sourceUrl(import.meta.env.VITE_LOGE_SOURCE);
