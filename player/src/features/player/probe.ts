// What this browser can play: asks the video element and the screen, then hands the answers to the pure builder in
// src/player/device-profile.ts. Read once per page load.
import { type Caps, type ProbeEnv, readCaps } from "../../../../src/player/device-profile.ts";

function browserEnv(): ProbeEnv {
  const video = document.createElement("video");
  const w = window as unknown as { ManagedMediaSource?: unknown; MediaSource?: unknown };
  return {
    userAgent: navigator.userAgent,
    canPlayType: (type) => video.canPlayType(type),
    mse: Boolean(w.MediaSource || w.ManagedMediaSource),
    hdrDisplay: window.matchMedia?.("(dynamic-range: high)").matches ?? false,
    screen: { width: window.screen.width, height: window.screen.height, dpr: window.devicePixelRatio || 1 },
    coarsePointer: window.matchMedia?.("(pointer: coarse)").matches ?? false,
  };
}

let cached: Caps | undefined;

export function probeCaps(): Caps {
  cached ??= readCaps(browserEnv());
  return cached;
}
