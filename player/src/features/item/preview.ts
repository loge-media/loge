// What a card already showed of a title, for its page to show while the rest is on its way.
import type { MediaCard, Suggestion } from "../../../../src/player/contracts.ts";

export interface Preview {
  name: string;
  year: number | null;
  poster: string | null;
  backdrop: string | null;
}

const MAX = 200;
const previews = new Map<string, Preview>();

export const titlePreviewKey = (kind: string, tmdb: string | number): string => `${kind}:${tmdb}`;

export const personPreviewKey = (id: string): string => `person:${id}`;

/** `key`: an item's id, or `titlePreviewKey` for a title that has none yet. */
export function rememberPreview(key: string, from: Pick<MediaCard | Suggestion, "name" | "year" | "poster">): void {
  const backdrop = "backdrop" in from && typeof from.backdrop === "string" ? from.backdrop : null;
  previews.delete(key);
  previews.set(key, { name: from.name, year: from.year, poster: from.poster, backdrop });
  if (previews.size > MAX) previews.delete(previews.keys().next().value as string);
}

/** With the session: the next profile is not shown what this one looked at. */
export const clearPreviews = (): void => previews.clear();

export const previewOf = (key: string): Preview | undefined => previews.get(key);
