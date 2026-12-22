import type Hls from "hls.js";
import { Loader2 } from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import type { PlayResponse } from "../../../../src/player/contracts.ts";
import type { MessageKey } from "../../i18n/en.ts";
import { useT } from "../../i18n/index.ts";
import type { Translator } from "../../i18n/translate.ts";
import { api } from "../../lib/api.ts";
import { logClientError } from "../../lib/client-log.ts";
import { formatMbit, formatNumber } from "../../lib/format.ts";
import { type Diagnosis, diagnose, type StallFacts } from "./diagnose.ts";

/** A short wait (seek, start) needs no explanation. */
const SHOW_MS = 2500;
/** Long enough to measure the buffer and ask the server. */
const DIAGNOSE_MS = 4500;
const POLL_MS = 3000;

function bufferedEnd(el: HTMLVideoElement): number {
  const t = el.currentTime;
  for (let i = 0; i < el.buffered.length; i += 1) {
    if (el.buffered.start(i) <= t + 0.5 && el.buffered.end(i) >= t) return el.buffered.end(i);
  }
  return t;
}

/** The sentence for a diagnosis, from the catalogue. */
export function stallText(d: Diagnosis, tr: Translator): { title: string; detail: string } {
  const { t } = tr;
  const speed = d.speed !== null ? t("unit.times", { n: formatNumber(d.speed, 1) }) : "";
  const need = d.bitrate !== null ? formatMbit(d.bitrate, tr) : "";
  const have = d.bandwidth !== null ? formatMbit(d.bandwidth, tr) : "";
  let key: MessageKey = `stall.detail.${d.reason}`;
  if (d.reason === "server-slow" && d.hardware === false) key = "stall.detail.server-slow-software";
  if (d.reason === "device-fill" && d.bitrate === null) key = "stall.detail.device-fill-unknown";
  return { title: t(`stall.${d.cause}.title`), detail: t(key, { speed, need, have }) };
}

/**
 * Spinner while the video waits, and after a few seconds the likely reason (device, server, source) with a way out:
 * a lower quality or another version.
 */
export function StallHint({
  video,
  hls,
  itemId,
  play,
  onLower,
  onOther,
}: {
  video: RefObject<HTMLVideoElement | null>;
  hls: RefObject<Hls | null>;
  itemId: string;
  play: PlayResponse;
  onLower: (() => void) | null;
  onOther: (() => void) | null;
}) {
  const tr = useT();
  const { t } = tr;
  const [phase, setPhase] = useState<"none" | "spin" | "why">("none");
  const [why, setWhy] = useState<Diagnosis | null>(null);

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

    const check = async () => {
      if (!since) return;
      const elapsed = Date.now() - since;
      if (elapsed < DIAGNOSE_MS) {
        setPhase("spin");
        timer = window.setTimeout(check, DIAGNOSE_MS - elapsed);
        return;
      }
      const { play: p, itemId: id } = live.current;
      const fillRate = (bufferedEnd(el) - startBuffer) / (elapsed / 1000);
      const bw = hls.current?.bandwidthEstimate;
      let server: StallFacts["server"];
      if (p.method === "DirectPlay") server = null;
      else
        server = await api.playHealth(id, p.playSessionId, p.fps ?? null).then(
          (h) => h.transcode,
          () => undefined,
        );
      if (!since) return;
      const d = diagnose({
        online: navigator.onLine,
        bitrate: p.bitrate,
        bandwidth: typeof bw === "number" && Number.isFinite(bw) && bw > 0 ? bw : null,
        fillRate: Number.isFinite(fillRate) ? fillRate : null,
        remote: p.remote,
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
      startBuffer = bufferedEnd(el);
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

  if (phase === "none") return null;
  const text = why ? stallText(why, tr) : null;
  return (
    <div className="pointer-events-none absolute inset-0 grid place-items-center p-6" role="status" aria-live="polite">
      <div className="pointer-events-auto flex max-w-[440px] flex-col items-center gap-3 rounded-xl bg-[rgba(0,0,0,0.7)] px-5 py-4 text-center backdrop-blur-md">
        <Loader2 aria-hidden="true" className="size-7 animate-spin text-white motion-reduce:animate-none" />
        {phase === "why" && why && text && (
          <>
            <p className="font-semibold">{text.title}</p>
            <p className="text-sm text-ink-2">{text.detail}</p>
            {((why.lower && onLower) || (why.other && onOther)) && (
              <div className="mt-1 flex flex-wrap justify-center gap-2">
                {why.lower && onLower && (
                  <button type="button" className="lg-btn lg-btn-sm lg-btn-primary" onClick={onLower}>
                    {t("stall.lower")}
                  </button>
                )}
                {why.other && onOther && (
                  <button type="button" className="lg-btn lg-btn-sm lg-btn-glass lg-glass" onClick={onOther}>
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
