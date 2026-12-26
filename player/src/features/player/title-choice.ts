// The audio and subtitle language picked for one film or series, on this device. A series has one pick for all its
// episodes. The choice in the user menu (audio-preference.ts) stays as it is.
import { create } from "zustand";
import type { ItemDetail } from "../../../../src/player/contracts.ts";
import { readStored, writeStored } from "../../lib/storage.ts";
import type { TitleChoice } from "./start-tracks.ts";

const KEY = "loge-player-titles";
/** The ones picked longest ago go first. */
export const MAX_TITLES = 300;

type Choices = Record<string, TitleChoice>;

const isCode = (x: unknown): x is string => typeof x === "string" && /^[a-z]{2}$/.test(x);

function readChoice(raw: unknown): TitleChoice {
  const { audio, subtitle } = (raw ?? {}) as Record<string, unknown>;
  const choice: TitleChoice = isCode(audio) ? { audio } : {};
  if (subtitle === null) choice.subtitle = null;
  else if (typeof subtitle === "object") {
    const { language, isForced } = subtitle as Record<string, unknown>;
    if (language === null || isCode(language)) choice.subtitle = { language, isForced: isForced === true };
  }
  return choice;
}

export function readChoices(raw: string | null): Choices {
  try {
    const all = JSON.parse(raw ?? "{}") as Record<string, unknown> | null;
    return Object.fromEntries(Object.entries(all ?? {}).map(([id, x]) => [id, readChoice(x)]));
  } catch {
    return {};
  }
}

/** `all` with another choice for one title, which becomes the newest; an empty one is dropped. */
export function putChoice(before: Choices, id: string, choice: TitleChoice): Choices {
  const { [id]: _, ...others } = before;
  const all = Object.keys(choice).length ? { ...others, [id]: choice } : others;
  return Object.fromEntries(Object.entries(all).slice(-MAX_TITLES));
}

const useChoices = create<{ all: Choices }>(() => ({ all: readChoices(readStored(KEY)) }));

const NONE: TitleChoice = {};

/** What a choice is kept under: the film, or the series of an episode. */
export const titleOf = (item: Pick<ItemDetail, "id" | "kind" | "seriesId">): string =>
  (item.kind === "Episode" && item.seriesId) || item.id;

export const useTitleChoice = (title: string): TitleChoice => useChoices((s) => s.all[title]) ?? NONE;

export const titleChoice = (title: string): TitleChoice => useChoices.getState().all[title] ?? NONE;

export function setTitleChoice(title: string, choice: TitleChoice): void {
  // Another tab may have kept something since. Without a storage this page's own have to do.
  const stored = readStored(KEY);
  const all = putChoice(stored === null ? useChoices.getState().all : readChoices(stored), title, choice);
  writeStored(KEY, JSON.stringify(all));
  useChoices.setState({ all });
}
