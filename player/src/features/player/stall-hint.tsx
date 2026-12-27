import type Hls from "hls.js";
import { Loader2 } from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import type { PlayResponse, Version } from "../../../../src/player/contracts.ts";
import type { MessageKey } from "../../i18n/en.ts";
import { useT } from "../../i18n/index.ts";
import type { Translator } from "../../i18n/translate.ts";
import { api } from "../../lib/api.ts";
import { logClientError } from "../../lib/client-log.ts";
import { cn } from "../../lib/cn.ts";
import { formatMbit, formatNumber } from "../../lib/format.ts";
import { resolutionLabel } from "../item/labels.ts";
import { whoIsAway } from "./away.ts";
import { type Diagnosis, diagnose, type StallFacts, wholeLine } from "./diagnose.ts";
import { LAST_SECONDS } from "./ending.ts";
import { Headway } from "./headway.ts";
import { measure, noteLine } from "./measure.ts";
import { isTv } from "./remote.ts";

/** A short wait (seek, start) needs no explanation. */
const SHOW_MS = 2500;
/** Long enough to measure the buffer and ask the server. */
const DIAGNOSE_MS = 4500;
const POLL_MS = 3000;
/** The line is timed again when the film still waits after this long. */
const LINE_MS = 15_000;

/** The ways out of a stall that there are for this film. */
export interface Offers {
  lower?: () => void;
  /** a version that is ready and needs less */
  smaller?: { version: Version; run: () => void };
  other?: () => void;
}

/** The film broke off and the server does not answer. Without a network it is this device that is away. */
const awayFrom = (online: boolean): Diagnosis =>
  diagnose({
    online,
    away: true,
    bitrate: null,
    bandwidth: null,
    fillRate: null,
    remote: false,
    server: undefined,
  });

function bufferedEnd(el: HTMLVideoElement): number {
  const t = el.currentTime;
  for (let i = 0; i < el.buffered.length; i += 1) {
    if (el.buffered.start(i) <= t + 0.5 && el.buffered.end(i) >= t) return el.buffered.end(i);
  }
  return t;
}

/** Nothing of the film was here yet: it has just begun, or was moved. A film that ran dry has its end of the buffer here. */
function nothingHere(el: HTMLVideoElement): boolean {
  const t = el.currentTime;
  for (let i = 0; i < el.buffered.length; i += 1)
    if (el.buffered.start(i) <= t + 0.5 && el.buffered.end(i) >= t - 1) return false;
  return true;
}

/** The sentence for a diagnosis, from the catalogue. */
export function stallText(d: Diagnosis, tr: Translator, offers: Offers = {}): { title: string; detail: string } {
  const { t } = tr;
  const speed = d.speed !== null ? t("unit.times", { n: formatNumber(d.speed, 1) }) : "";
  const need = d.bitrate !== null ? formatMbit(d.bitrate, tr) : "";
  const have = d.bandwidth !== null ? formatMbit(d.bandwidth, tr) : "";
  let key: MessageKey = `stall.detail.${d.reason}`;
  if (d.reason === "server-slow" && d.hardware === false) key = "stall.detail.server-slow-software";
  if (d.reason === "server-slow" && offers.smaller) key = "stall.detail.server-slow-ready";
  else if (d.reason === "server-slow" && !offers.lower) key = "stall.detail.server-slow-end";
  if (d.reason === "device-fill" && d.bitrate === null) key = "stall.detail.device-fill-unknown";
  const title = d.reason === "server-first" ? "stall.first.title" : (`stall.${d.cause}.title` as const);
  return { title: t(title), detail: t(key, { speed, need, have }) };
}

/** A remote has no pointer: OK takes the first way out, unless the focus is somewhere already. */
function remoteFocus(row: HTMLDivElement | null): void {
  if (row && isTv(navigator.userAgent) && document.activeElement === document.body)
    row.querySelector("button")?.focus();
}

/** "720p · 1.8 Mbit/s": what tells the offered version from the running one. */
function sizeOf(v: Version, tr: Translator): string {
  return [resolutionLabel(v.height), v.bitrate !== null ? formatMbit(v.bitrate, tr) : null].filter(Boolean).join(" · ");
}

/**
 * Spinner while the video waits, and after a few seconds the likely reason (device, server, source) with a way out:
 * a lower quality, a smaller version that is ready, or another one.
 */
export function StallHint({
  video,
  hls,
  itemId,
  play,
  offers: offersFor,
  away = false,
}: {
  video: RefObject<HTMLVideoElement | null>;
  hls: RefObject<Hls | null>;
  itemId: string;
  play: PlayResponse;
  offers: (d: Diagnosis) => Offers;
  /** The film broke off because the server is not there and the page waits for it, or opens it again. */
  away?: false | "away" | "opening";
}) {
  const tr = useT();
  const { t } = tr;
  const [phase, setPhase] = useState<"none" | "spin" | "why">("none");
  const [found, setWhy] = useState<Diagnosis | null>(null);

  // Facts for the props that change while one stall runs.
  const live = useRef({ play, itemId });
  live.current = { play, itemId };

  useEffect(() => {
    const el = video.current;
    if (!el) return;
    let since = 0;
    let startBuffer = 0;
    let timer = 0;
    let logged = false;
    let lastTime = el.currentTime;
    let line: number | null = null;
    let lineAt = 0;
    const headway = new Headway();

    const check = async () => {
      if (!since) return;
      const elapsed = Date.now() - since;
      if (elapsed < DIAGNOSE_MS) {
        setPhase("spin");
        timer = window.setTimeout(check, DIAGNOSE_MS - elapsed);
        return;
      }
      const { play: p, itemId: id } = live.current;
      // At the end nothing is slow: the watch page finds out that the film is over (ending.ts).
      if (p.runtimeTicks && el.currentTime > 0 && p.runtimeTicks / 10_000_000 - el.currentTime < LAST_SECONDS) {
        timer = window.setTimeout(check, POLL_MS);
        return;
      }
      const stall = since;
      const rate = (bufferedEnd(el) - startBuffer) / (elapsed / 1000);
      const fillRate = Number.isFinite(rate) ? rate : null;
      const again = Date.now() - lineAt > LINE_MS;
      const [server, timed, gone]: [StallFacts["server"], number | null, Awaited<ReturnType<typeof whoIsAway>>] =
        await Promise.all([
          p.method === "DirectPlay"
            ? null
            : api.playHealth(id, p.playSessionId, p.fps ?? null).then(
                (h) => h.transcode,
                () => undefined,
              ),
          again && navigator.onLine ? measure() : null,
          whoIsAway(),
        ]);
      if (since !== stall) return;
      headway.note(server?.reached, Date.now());
      if (again) {
        lineAt = Date.now();
        line = wholeLine(timed, fillRate, p.bitrate);
        // The next film starts with what this one has taught.
        if (line !== null) noteLine(line);
      }
      // hls.js times its segments, and those of a server that converts come as slowly as it makes them.
      const bw = p.videoTranscode ? null : hls.current?.bandwidthEstimate;
      const d = diagnose({
        online: navigator.onLine,
        // what was timed came from Loge's server, so it is there; Jellyfin may still be away
        away: gone === "jellyfin" || (gone === "loge" && timed === null),
        bitrate: p.bitrate,
        bandwidth: line ?? (typeof bw === "number" && Number.isFinite(bw) && bw > 0 ? bw : null),
        fillRate,
        remote: p.remote,
        first: nothingHere(el) && headway.works(Date.now()),
        server,
      });
      setWhy(d);
      setPhase("why");
      if (!logged) {
        logged = true;
        logClientError("info", "player stall", `${d.cause} ${p.method}${server?.speed ? ` ${server.speed}x` : ""}`);
      }
      timer = window.setTimeout(check, POLL_MS);
    };

    const begin = () => {
      if (since) return;
      since = Date.now();
      lineAt = 0;
      startBuffer = bufferedEnd(el);
      // Only moving on from here ends it: after a jump, the event for the new position can come later than this one.
      lastTime = el.currentTime;
      window.clearTimeout(timer);
      timer = window.setTimeout(check, SHOW_MS);
    };
    const end = () => {
      since = 0;
      window.clearTimeout(timer);
      setPhase("none");
      setWhy(null);
    };
    // Ready but paused (autoplay blocked): nothing is hanging.
    const onCanPlay = () => {
      if (el.paused) end();
    };
    const onTime = () => {
      if (el.currentTime !== lastTime && !el.paused) end();
      lastTime = el.currentTime;
    };

    // Waiting from the start until the first frame plays, too.
    if (el.paused && el.readyState < 3) begin();
    el.addEventListener("waiting", begin);
    el.addEventListener("playing", end);
    el.addEventListener("timeupdate", onTime);
    el.addEventListener("pause", end);
    el.addEventListener("canplay", onCanPlay);
    return () => {
      since = 0;
      window.clearTimeout(timer);
      el.removeEventListener("waiting", begin);
      el.removeEventListener("playing", end);
      el.removeEventListener("timeupdate", onTime);
      el.removeEventListener("pause", end);
      el.removeEventListener("canplay", onCanPlay);
    };
  }, [video, hls]);

  if (phase === "none" && !away) return null;
  const why = away === "away" ? awayFrom(navigator.onLine) : found;
  const offers = why ? offersFor(why) : {};
  const text = why ? stallText(why, tr, offers) : null;
  const { lower, smaller, other } = offers;
  // A server that is too slow is helped most by what it need not convert.
  const smallerFirst = smaller && (why?.cause === "server" || !lower);
  const smallerButton = smaller && (
    <button
      type="button"
      className={cn("lg-btn lg-btn-sm", smallerFirst ? "lg-btn-primary" : "lg-btn-glass lg-glass")}
      onClick={smaller.run}
    >
      {t("stall.smaller", { version: sizeOf(smaller.version, tr) })}
    </button>
  );
  return (
    <div className="pointer-events-none absolute inset-0 grid place-items-center p-6" role="status" aria-live="polite">
      <div className="pointer-events-auto flex max-w-[440px] flex-col items-center gap-3 rounded-xl bg-[rgba(0,0,0,0.7)] px-5 py-4 text-center backdrop-blur-md">
        <Loader2 aria-hidden="true" className="size-7 animate-spin text-white motion-reduce:animate-none" />
        {(away === "away" || (!away && phase === "why")) && why && text && (
          <>
            <p className="font-semibold">{text.title}</p>
            <p className="text-sm text-ink-2">{text.detail}</p>
            {(lower || smaller || other) && (
              <div ref={remoteFocus} data-remote-row className="mt-1 flex flex-wrap justify-center gap-2">
                {smallerFirst && smallerButton}
                {lower && (
                  <button
                    type="button"
                    className={cn("lg-btn lg-btn-sm", smallerFirst ? "lg-btn-glass lg-glass" : "lg-btn-primary")}
                    onClick={lower}
                  >
                    {t("stall.lower")}
                  </button>
                )}
                {!smallerFirst && smallerButton}
                {other && (
                  <button type="button" className="lg-btn lg-btn-sm lg-btn-glass lg-glass" onClick={other}>
                    {t("stall.other")}
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
