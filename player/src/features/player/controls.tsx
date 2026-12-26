import { Menu } from "@base-ui/react/menu";
import {
  ArrowLeft,
  Check,
  Gauge,
  Languages,
  Layers,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Square,
  Volume2,
  VolumeX,
} from "lucide-react";
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { Track, Version } from "../../../../src/player/contracts.ts";
import { QUALITY_STEPS } from "../../../../src/player/device-profile.ts";
import { useT } from "../../i18n/index.ts";
import { cn } from "../../lib/cn.ts";
import { formatClock } from "../../lib/format.ts";
import { groupVersions, namesGroups, trackLabel, versionLong } from "../item/labels.ts";
import { type Quality, readQuality, stepLabel } from "./quality.ts";
import { isBack, isTv } from "./remote.ts";

// The player's own controls for desktop and phone: tap or move to show, hidden after 3 s of playback, big touch
// targets, keyboard (Space/K, ←/→, ↑/↓, M, F, Esc). The <video> has no native controls.
// A television's remote has four arrows, OK and Back: ↑/↓ go to the controls and back to the film (the volume is the
// television's), ←/→ from one button to the next.

const fmt = formatClock;

export interface PlayerControlsProps {
  video: RefObject<HTMLVideoElement | null>;
  title: string;
  badge: string | null;
  ready: boolean;
  runtime: number;
  audio: Track[];
  audioIndex: number | null;
  subtitles: Array<Track & { url: string | null }>;
  subtitleIndex: number;
  versions: Version[];
  versionId: string | null;
  prefer: readonly string[];
  originalLanguage: string | null;
  quality: Quality;
  /** What "Auto" allows at the moment, "720p · 2 Mbit/s"; null without a limit. */
  auto: string | null;
  onQuality: (quality: Quality) => void;
  onBack: () => void;
  onAudio: (index: number) => void;
  onSubtitle: (index: number) => void;
  onVersion: (id: string) => void;
}

const tv = isTv(navigator.userAgent);

/** The buttons a remote moves between: the controls, or the ways out of a stall while they have the focus. */
const ROW = "[data-remote-row]";

/** ↑/↓/←/→ of a remote; false when the key is for the film (←/→ jump in it while no control has the focus). */
function moveFocus(key: string, bar: HTMLElement | null): boolean {
  const row = document.activeElement?.closest(ROW) ?? document.querySelector(`[role=alert] ${ROW}`) ?? bar;
  const all = [...(row?.querySelectorAll<HTMLElement>("button:not([disabled])") ?? [])].filter((x) => x.offsetParent);
  const at = all.indexOf(document.activeElement as HTMLElement);
  if (at < 0) {
    if (key === "ArrowUp" || key === "ArrowDown") all[0]?.focus();
    return key === "ArrowUp" || key === "ArrowDown";
  }
  if (key === "ArrowUp" || key === "ArrowDown") all[at]?.blur();
  else all[Math.min(all.length - 1, Math.max(0, at + (key === "ArrowRight" ? 1 : -1)))]?.focus();
  return true;
}

export function PlayerControls(p: PlayerControlsProps) {
  const { t } = useT();
  const { video } = p;
  const [visible, setVisible] = useState(true);
  const [paused, setPaused] = useState(true);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [scrub, setScrub] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const hideTimer = useRef(0);
  /** what pressed the picture last; WebKit calls the `click` of a tap a mouse's, only the press tells them apart */
  const press = useRef("");
  const slider = useRef<HTMLInputElement>(null);
  /** where the time line was moved to, until the film jumps there */
  const pending = useRef<number | null>(null);
  const keyed = useRef(false);
  const bar = useRef<HTMLDivElement>(null);

  const hideSoon = useCallback(() => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      const el = video.current;
      if (el && !el.paused) setVisible(false);
    }, 3000);
  }, [video]);

  const poke = useCallback(() => {
    setVisible(true);
    hideSoon();
  }, [hideSoon]);

  /** The time line shows the film again. */
  const letGo = useCallback(() => {
    pending.current = null;
    setScrub(null);
  }, []);

  const jump = useCallback(() => {
    if (pending.current !== null && video.current) video.current.currentTime = pending.current;
    letGo();
  }, [video, letGo]);

  // iOS moves the knob for a short tap only after `pointerup`, and VoiceOver moves it without any press: then the browser's
  // own `change` (React's is `input`) is what ends it. A held key ends with `keyup`, not with every step.
  useEffect(() => {
    const el = slider.current;
    const onChange = () => {
      if (!keyed.current) jump();
    };
    el?.addEventListener("change", onChange);
    return () => el?.removeEventListener("change", onChange);
  }, [jump]);

  // `ready` re-subscribes once the stream is attached (the element is the same, its source is new).
  // biome-ignore lint/correctness/useExhaustiveDependencies: p.ready is the re-subscribe trigger
  useEffect(() => {
    const el = video.current;
    if (!el) return;
    const sync = () => {
      setPaused(el.paused);
      setTime(el.currentTime);
      setDuration(Number.isFinite(el.duration) ? el.duration : 0);
      setVolume(el.volume);
      setMuted(el.muted);
    };
    const onPause = () => {
      sync();
      setVisible(true);
    };
    const events = ["timeupdate", "durationchange", "volumechange", "play", "playing", "loadedmetadata"] as const;
    for (const e of events) el.addEventListener(e, sync);
    el.addEventListener("pause", onPause);
    // A film that starts by itself hides them, too, without waiting for the first move or tap.
    el.addEventListener("playing", hideSoon);
    sync();
    return () => {
      for (const e of events) el.removeEventListener(e, sync);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("playing", hideSoon);
    };
  }, [video, p.ready, hideSoon]);

  useEffect(() => {
    const onFs = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onFs);
    return () => {
      document.removeEventListener("fullscreenchange", onFs);
      window.clearTimeout(hideTimer.current);
    };
  }, []);

  const toggle = useCallback(() => {
    const el = video.current;
    if (!el) return;
    if (el.paused) void el.play().catch(() => undefined);
    else el.pause();
    poke();
  }, [video, poke]);

  const seekBy = useCallback(
    (delta: number) => {
      const el = video.current;
      if (!el) return;
      const end = Number.isFinite(el.duration) ? el.duration - 1 : Number.POSITIVE_INFINITY;
      el.currentTime = Math.max(0, Math.min(end, el.currentTime + delta));
      poke();
    },
    [video, poke],
  );

  const toggleFullscreen = useCallback(() => {
    const el = video.current;
    const box = el?.parentElement;
    if (!el || !box) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else if (box.requestFullscreen) void box.requestFullscreen().catch(() => undefined);
    else (el as HTMLVideoElement & { webkitEnterFullscreen?: () => void }).webkitEnterFullscreen?.();
    poke();
  }, [video, poke]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isBack(e)) {
        // The remote's Back closes an open menu first, as Esc does.
        e.preventDefault();
        const menu = document.activeElement?.closest("[role=menu]");
        if (menu) menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        else p.onBack();
        return;
      }
      if (e.key === "Tab") poke(); // the focus never moves onto something unseen
      const inMenu = menuOpen || !!(e.target as HTMLElement | null)?.closest("[role=menu]");
      if (tv && !inMenu && e.key.startsWith("Arrow") && moveFocus(e.key, bar.current)) {
        e.preventDefault();
        poke();
        return;
      }
      if (inMenu || (e.target as HTMLElement | null)?.closest("input")) return;
      const el = video.current;
      if (!el) return;
      const k = e.key.toLowerCase();
      if (k === " " || k === "k" || (tv && k === "enter" && !document.activeElement?.closest(ROW))) {
        e.preventDefault();
        toggle();
      } else if (k === "arrowleft" || k === "j") seekBy(-10);
      else if (k === "arrowright" || k === "l") seekBy(10);
      else if (k === "arrowup") {
        e.preventDefault();
        el.volume = Math.min(1, el.volume + 0.1);
        poke();
      } else if (k === "arrowdown") {
        e.preventDefault();
        el.volume = Math.max(0, el.volume - 0.1);
        poke();
      } else if (k === "m") {
        el.muted = !el.muted;
        poke();
      } else if (k === "f") toggleFullscreen();
      else if (k === "escape" && !document.fullscreenElement) p.onBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [video, toggle, seekBy, toggleFullscreen, poke, menuOpen, p.onBack]);

  const dur = duration || p.runtime;
  const shown = visible || paused || menuOpen || scrub !== null;
  // Faded out they are still there: a tap then belongs to the picture below.
  const takesTaps = shown ? "pointer-events-auto" : "pointer-events-none";
  const pos = scrub ?? time;

  return (
    <div
      className={cn("absolute inset-0 select-none", shown ? "cursor-default" : "cursor-none")}
      onPointerMove={(e) => {
        if (e.pointerType === "mouse") poke();
      }}
    >
      {/* Tap target over the picture: desktop click toggles playback, a tap on phones shows/hides the controls. */}
      <button
        type="button"
        aria-label={paused ? t("player.play") : t("player.pause")}
        className="absolute inset-0 size-full"
        onPointerDown={(e) => {
          press.current = e.pointerType;
        }}
        onPointerCancel={() => {
          press.current = ""; // a swipe: no click follows
        }}
        onClick={() => {
          const by = press.current;
          press.current = ""; // the next click may come from a key or a screen reader, without a press
          if (by === "touch") {
            if (shown && !paused) setVisible(false);
            else poke();
          } else toggle();
        }}
        onDoubleClick={toggleFullscreen}
      />

      {paused && p.ready && (
        <button
          type="button"
          aria-label={t("player.play")}
          onClick={toggle}
          className="absolute top-1/2 left-1/2 grid size-20 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-pill bg-[rgba(255,255,255,0.92)] text-on-light shadow-2xl"
        >
          <Play aria-hidden="true" className="ml-1 size-9 fill-current" />
        </button>
      )}

      {/* Loge Desktop on the Mac: the window moves by its top edge here, too. */}
      <div aria-hidden="true" data-window-bar className="lg-window-edge" />
      <div
        className={cn(
          "lg-window-inset pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-3 bg-[linear-gradient(180deg,rgba(0,0,0,0.72),rgba(0,0,0,0))] p-[max(16px,env(safe-area-inset-top))_max(16px,env(safe-area-inset-right))_40px_max(16px,env(safe-area-inset-left))] transition-opacity duration-300",
          shown ? "opacity-100" : "opacity-0",
        )}
      >
        <div className={cn("flex min-w-0 items-center gap-3", takesTaps)}>
          <button
            type="button"
            onClick={p.onBack}
            className="grid size-11 place-items-center rounded-pill bg-[rgba(0,0,0,0.45)]"
            aria-label={t("player.back")}
          >
            <ArrowLeft aria-hidden="true" className="size-5" />
          </button>
          <div className="min-w-0">
            <p className="truncate font-semibold">{p.title}</p>
            {p.badge && <p className="truncate text-xs text-[rgba(255,255,255,0.72)]">{p.badge}</p>}
          </div>
        </div>
      </div>

      <div
        className={cn(
          "pointer-events-none absolute inset-x-0 bottom-0 bg-[linear-gradient(0deg,rgba(0,0,0,0.8),rgba(0,0,0,0))] px-[max(16px,env(safe-area-inset-left))] pt-16 pb-[max(16px,env(safe-area-inset-bottom))] transition-opacity duration-300 md:px-8 md:pb-6",
          shown ? "opacity-100" : "opacity-0",
        )}
      >
        <div className={cn("flex items-center gap-3 text-xs text-[rgba(255,255,255,0.8)] tabular-nums", takesTaps)}>
          <span className="w-12 text-right">{fmt(pos)}</span>
          <input
            ref={slider}
            type="range"
            aria-label={t("player.position")}
            min={0}
            max={Math.max(1, Math.floor(dur))}
            step={1}
            value={Math.floor(Math.min(pos, dur || pos))}
            disabled={!p.ready || !dur}
            onChange={(e) => {
              pending.current = Number(e.target.value);
              setScrub(pending.current);
              poke();
            }}
            onPointerUp={jump}
            // A call or a gesture of the system took the finger away: nobody chose this place, so the film stays.
            // Not `pointercancel`: that also comes in the middle of a drag, when the finger strays upwards.
            onTouchCancel={letGo}
            // The keys did choose it, and their `keyup` goes to whatever has the focus now.
            onBlur={() => {
              keyed.current = false;
              jump();
            }}
            onKeyDown={() => {
              keyed.current = true;
            }}
            onKeyUp={() => {
              keyed.current = false;
              jump();
            }}
            className="lg-range lg-range-video h-6 flex-1"
          />
          <span className="w-12">-{fmt(Math.max(0, dur - pos))}</span>
        </div>

        <div ref={bar} data-remote-row className={cn("mt-2 flex items-center gap-1 md:gap-2", takesTaps)}>
          <Ctl label={t("player.seekBack")} onClick={() => seekBy(-10)}>
            <RotateCcw aria-hidden="true" className="size-5" />
          </Ctl>
          <button
            type="button"
            aria-label={paused ? t("player.play") : t("player.pause")}
            onClick={toggle}
            className="grid size-12 place-items-center rounded-pill bg-white text-on-light"
          >
            {paused ? (
              <Play aria-hidden="true" className="ml-0.5 size-5 fill-current" />
            ) : (
              <Pause aria-hidden="true" className="size-5 fill-current" />
            )}
          </button>
          <Ctl label={t("player.seekForward")} onClick={() => seekBy(10)}>
            <RotateCw aria-hidden="true" className="size-5" />
          </Ctl>
          {/* The same as Back, which a narrow phone has room for. */}
          <Ctl label={t("player.stop")} onClick={p.onBack} className="max-[430px]:hidden">
            <Square aria-hidden="true" className="size-4.5 fill-current" />
          </Ctl>

          <div className="ml-2 hidden items-center gap-2 md:flex">
            <Ctl
              label={muted ? t("player.unmute") : t("player.mute")}
              onClick={() => {
                const el = video.current;
                if (el) el.muted = !el.muted;
              }}
            >
              {muted || volume === 0 ? (
                <VolumeX aria-hidden="true" className="size-5" />
              ) : (
                <Volume2 aria-hidden="true" className="size-5" />
              )}
            </Ctl>
            <input
              type="range"
              aria-label={t("player.volume")}
              min={0}
              max={100}
              value={Math.round((muted ? 0 : volume) * 100)}
              onChange={(e) => {
                const el = video.current;
                if (!el) return;
                el.volume = Number(e.target.value) / 100;
                el.muted = el.volume === 0;
              }}
              className="lg-range lg-range-video w-24"
            />
          </div>

          <span className="flex-1" />

          {(p.audio.length > 1 || p.subtitles.length > 0) && <TrackMenu {...p} onOpenChange={setMenuOpen} />}
          {p.versions.length > 1 && <VersionMenu {...p} onOpenChange={setMenuOpen} />}
          <QualityMenu {...p} onOpenChange={setMenuOpen} />
          <Ctl label={fullscreen ? t("player.exitFullscreen") : t("player.fullscreen")} onClick={toggleFullscreen}>
            {fullscreen ? (
              <Minimize aria-hidden="true" className="size-5" />
            ) : (
              <Maximize aria-hidden="true" className="size-5" />
            )}
          </Ctl>
        </div>
      </div>
    </div>
  );
}

function Ctl({
  label,
  onClick,
  children,
  className,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        "grid size-11 place-items-center rounded-pill text-white hover:bg-[rgba(255,255,255,0.14)]",
        className,
      )}
    >
      {children}
    </button>
  );
}

function TrackMenu(p: PlayerControlsProps & { onOpenChange: (open: boolean) => void }) {
  const tr = useT();
  const { t } = tr;
  return (
    <Menu.Root onOpenChange={p.onOpenChange}>
      <Menu.Trigger
        className="grid size-11 place-items-center rounded-pill text-white hover:bg-[rgba(255,255,255,0.14)]"
        aria-label={t("player.tracks")}
        title={t("player.tracks")}
      >
        <Languages aria-hidden="true" className="size-5" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="top" sideOffset={10} align="end" className="z-[110] outline-none">
          <Menu.Popup className="lg-menu lg-popover max-h-[60vh] w-[min(340px,92vw)] overflow-y-auto">
            {p.audio.length > 1 && (
              <Menu.Group>
                <Menu.GroupLabel className="px-3 pt-2 pb-1 text-xs font-semibold text-ink-3 uppercase">
                  {t("player.audio")}
                </Menu.GroupLabel>
                {p.audio.map((a) => (
                  <Menu.Item key={a.index} className="lg-menu-item" onClick={() => p.onAudio(a.index)}>
                    <span className="w-4">
                      {a.index === p.audioIndex && <Check aria-hidden="true" className="size-4" />}
                    </span>
                    <span className="truncate">{trackLabel(a, tr)}</span>
                  </Menu.Item>
                ))}
              </Menu.Group>
            )}
            <Menu.Group>
              <Menu.GroupLabel className="px-3 pt-2 pb-1 text-xs font-semibold text-ink-3 uppercase">
                {t("player.subtitles")}
              </Menu.GroupLabel>
              <Menu.Item className="lg-menu-item" onClick={() => p.onSubtitle(-1)}>
                <span className="w-4">{p.subtitleIndex === -1 && <Check aria-hidden="true" className="size-4" />}</span>
                {t("player.subtitlesOff")}
              </Menu.Item>
              {p.subtitles.map((s) => (
                <Menu.Item key={s.index} className="lg-menu-item" onClick={() => p.onSubtitle(s.index)}>
                  <span className="w-4">
                    {s.index === p.subtitleIndex && <Check aria-hidden="true" className="size-4" />}
                  </span>
                  <span className="truncate">{trackLabel(s, tr)}</span>
                  {!s.url && <span className="lg-tag ml-auto">{t("player.burnIn")}</span>}
                </Menu.Item>
              ))}
            </Menu.Group>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

type VersionMenuProps = Pick<
  PlayerControlsProps,
  "versions" | "versionId" | "prefer" | "originalLanguage" | "onVersion"
> & {
  onOpenChange?: (open: boolean) => void;
  /** a button with words, in place of the icon */
  words?: string;
};

export function VersionMenu(p: VersionMenuProps) {
  const tr = useT();
  const { t } = tr;
  const groups = groupVersions(p.versions, p.prefer, p.originalLanguage);
  return (
    <Menu.Root onOpenChange={(open) => p.onOpenChange?.(open)}>
      {p.words ? (
        <Menu.Trigger className="lg-btn lg-btn-glass lg-glass">{p.words}</Menu.Trigger>
      ) : (
        <Menu.Trigger
          className="grid size-11 place-items-center rounded-pill text-white hover:bg-[rgba(255,255,255,0.14)]"
          aria-label={t("player.version")}
          title={t("player.version")}
        >
          <Layers aria-hidden="true" className="size-5" />
        </Menu.Trigger>
      )}
      <Menu.Portal>
        <Menu.Positioner side="top" sideOffset={10} align="end" className="z-[110] outline-none">
          <Menu.Popup className="lg-menu lg-popover max-h-[60vh] w-[min(380px,92vw)] overflow-y-auto">
            {groups.map((g) => (
              <Menu.Group key={g.label}>
                {namesGroups(groups) && (
                  <Menu.GroupLabel className="px-3 pt-2 pb-1 text-xs font-semibold text-ink-3 uppercase">
                    {t(g.label)}
                  </Menu.GroupLabel>
                )}
                {g.versions.map((v) => (
                  <Menu.Item key={v.id} className="lg-menu-item" onClick={() => p.onVersion(v.id)}>
                    <span className="w-4">
                      {v.id === p.versionId && <Check aria-hidden="true" className="size-4" />}
                    </span>
                    <span className="truncate">{versionLong(v, tr)}</span>
                  </Menu.Item>
                ))}
              </Menu.Group>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

function QualityMenu(p: PlayerControlsProps & { onOpenChange: (open: boolean) => void }) {
  const tr = useT();
  const { t } = tr;
  const items: { value: Quality; label: string; hint?: string }[] = [
    {
      value: "auto",
      label: t("quality.auto"),
      ...(p.quality === "auto" && p.auto ? { hint: t("quality.autoNow", { step: p.auto }) } : {}),
    },
    { value: "original", label: t("quality.original"), hint: t("quality.originalHint") },
    ...QUALITY_STEPS.map((value) => ({ value, label: stepLabel(value, tr) })),
  ];
  return (
    <Menu.Root onOpenChange={p.onOpenChange}>
      <Menu.Trigger
        className="grid size-11 place-items-center rounded-pill text-white hover:bg-[rgba(255,255,255,0.14)]"
        aria-label={t("quality.menu")}
        title={t("quality.menu")}
      >
        <Gauge aria-hidden="true" className="size-5" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="top" sideOffset={10} align="end" className="z-[110] outline-none">
          <Menu.Popup className="lg-menu lg-popover max-h-[60vh] w-[min(300px,92vw)] overflow-y-auto">
            <Menu.RadioGroup
              value={String(p.quality)}
              onValueChange={(v) => p.onQuality(readQuality(String(v)))}
              aria-label={t("quality.menu")}
            >
              {items.map((q) => (
                <Menu.RadioItem key={q.value} value={String(q.value)} className="lg-menu-item" closeOnClick>
                  <span className="w-4 shrink-0">
                    <Menu.RadioItemIndicator>
                      <Check aria-hidden="true" className="size-4" />
                    </Menu.RadioItemIndicator>
                  </span>
                  <span className="shrink-0">{q.label}</span>
                  {q.hint && <span className="ml-auto truncate text-xs font-normal text-ink-3">{q.hint}</span>}
                </Menu.RadioItem>
              ))}
            </Menu.RadioGroup>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
