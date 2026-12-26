/**
 * Where the source of the running Loge is: AGPL-3.0 §13, whoever uses it over a network can get exactly that source.
 * The build says which commit it is made from (VITE_LOGE_COMMIT: Dockerfile, scripts/desktop/build.ts). Without one, or
 * with changes that are in no commit, the link leads to the repository.
 *
 * Whoever publishes a changed Loge, or an app around these pages, sets VITE_LOGE_SOURCE to the address of their own source.
 * An app that swaps modules by path can put its own in the place of this one: it exports SOURCE_URL and nothing else is asked.
 */
export function sourceUrl(own?: string, commit?: string): string {
  if (own && /^https:\/\//.test(own)) return own;
  const repo = "https://github.com/loge-media/loge";
  return commit && /^[0-9a-f]{40}$/.test(commit) ? `${repo}/tree/${commit}` : repo;
}

// Vite puts both values here at build time, and only where they are written out like this.
declare global {
  interface ImportMetaEnv {
    readonly VITE_LOGE_SOURCE?: string;
    readonly VITE_LOGE_COMMIT?: string;
  }
  interface ImportMeta {
    readonly env: ImportMetaEnv;
  }
}

export const SOURCE_URL = sourceUrl(import.meta.env.VITE_LOGE_SOURCE, import.meta.env.VITE_LOGE_COMMIT);
