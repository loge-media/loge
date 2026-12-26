import { isTv } from "../features/player/remote.ts";

/** A finger's screen, where the keyboard comes up over the page. */
export const isTouch = (): boolean => window.matchMedia("(pointer: coarse)").matches && !isTv(navigator.userAgent);
