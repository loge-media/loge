// From the sign-in to the start page: a curtain with Loge's ring closes, the start page gets ready behind it, and it
// opens through the ring. It covers the time the first answer takes and adds none: it opens with that answer.
// Everything that moves is `transform` and `opacity` of layers of their own, so it is smooth while the page is busy.

/** Loge's ring, as in favicon.svg. */
const RING = `<svg viewBox="9.5 9.5 45 45" fill="none" stroke-width="11"><path d="M32 15a17 17 0 0 1 17 17" stroke="#ffc371"/><path d="M49 32a17 17 0 0 1-17 17" stroke="#6fb6ff"/><path d="M32 49a17 17 0 0 1-17-17" stroke="#8ee05e"/><path d="M15 32a17 17 0 0 1 17-17" stroke="#ff5f6d"/></svg>`;
/** The hole in the veil, and how much larger the ring is drawn than it stands, so it stays sharp (styles.css). */
const HOLE = 36;
const DRAWN = 3;
const CLOSE_MS = 140;
const OPEN_MS = 460;
/** A server that takes longer shows the page as far as it is. */
const PATIENCE_MS = 1_200;
/** On a device that can't keep up, the page is simply there. */
const LATE_MS = 250;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** Goes on with `go` once `ready` is there, behind the curtain. */
export async function behindCurtain(ready: Promise<unknown>, go: () => Promise<void>): Promise<void> {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches || document.hidden) return go();
  const curtain = document.createElement("div");
  curtain.className = "lg-curtain";
  curtain.setAttribute("aria-hidden", "true");
  curtain.innerHTML = `<div data-veil></div><div data-grows><div data-lid></div>${RING}</div>`;
  document.body.append(curtain);
  // The form behind it takes no second Enter.
  const form = document.getElementById("root");
  form?.toggleAttribute("inert", true);
  try {
    const closed = curtain.animate({ opacity: [0, 1] }, { duration: CLOSE_MS, easing: "ease-out", fill: "backwards" });
    await Promise.all([
      Promise.race([closed.finished.catch(() => undefined), pause(CLOSE_MS + LATE_MS)]),
      Promise.race([ready.catch(() => undefined), pause(PATIENCE_MS)]),
    ]);
    form?.toggleAttribute("inert", false);
    await go();
    // Painted before it shows. In a hidden tab there are no frames.
    await Promise.race([frame().then(frame), pause(LATE_MS)]);
    curtain.style.pointerEvents = "none";
    await Promise.race([open(curtain), pause(OPEN_MS + LATE_MS)]);
  } finally {
    form?.toggleAttribute("inert", false);
    curtain.remove();
  }
}

function open(curtain: HTMLElement): Promise<unknown> {
  const part = (name: string) => curtain.querySelector(`[data-${name}]`) as HTMLElement;
  const scale = (Math.hypot(innerWidth, innerHeight) / 2 / HOLE) * 1.05;
  const timing = { duration: OPEN_MS, easing: "cubic-bezier(0.6, 0, 0.25, 1)", fill: "forwards" } as const;
  part("lid").animate({ opacity: [1, 0] }, { duration: 160, fill: "forwards" });
  part("grows").animate({ opacity: [1, 0] }, { delay: 150, duration: 190, fill: "forwards" });
  part("grows").animate({ transform: [`scale(${1 / DRAWN})`, `scale(${scale / DRAWN})`] }, timing);
  const veil = part("veil").animate({ transform: ["scale(1)", `scale(${scale})`] }, timing);
  return veil.finished.catch(() => undefined);
}
