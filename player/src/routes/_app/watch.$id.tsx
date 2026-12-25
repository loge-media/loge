import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import type Hls from "hls.js";
import { ArrowLeft, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ItemDetail, PlayResponse, ProgressRequest, Version } from "../../../../src/player/contracts.ts";
import { buildProfile, type Caps, LOWER_BITRATES, MAX_BITRATE } from "../../../../src/player/device-profile.ts";
import { isClip, sameLength } from "../../../../src/player/runtime.ts";
import { versionShort } from "../../features/item/labels.ts";
import { itemQuery } from "../../features/item/queries.ts";
import { usePrefer } from "../../features/player/audio-preference.ts";
import { PlayerControls } from "../../features/player/controls.tsx";
import { lowerBitrate } from "../../features/player/diagnose.ts";
import { pickAudio, pickSubtitle, resolvePrefer } from "../../features/player/language.ts";
import { probeCaps } from "../../features/player/probe.ts";
import {
  backTarget,
  justBegun,
  progressBody,
  resumeSpot,
  type Spot,
  secondsFor,
  subtitleSwitch,
  TICKS,
  versionsToTry,
} from "../../features/player/session.ts";
import { StallHint } from "../../features/player/stall-hint.tsx";
import { useConfig } from "../../features/shell/config.ts";
import { toast } from "../../features/shell/toast-store.ts";
import { useT } from "../../i18n/index.ts";
import { ApiError, api } from "../../lib/api.ts";
import { logClientError } from "../../lib/client-log.ts";
import { errorText } from "../../lib/errors.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";
import { episodeLabel } from "../../ui/media.tsx";

export const Route = createFileRoute("/_app/watch/$id")({
  validateSearch: (raw: Record<string, unknown>): { v?: string; restart?: boolean } => ({
    ...(typeof raw.v === "string" && /^[\w-]{1,64}$/.test(raw.v) ? { v: raw.v } : {}),
    ...(raw.restart === true ? { restart: true } : {}),
  }),
  component: WatchPage,
});

/** One opened stream: everything that, when it changes, means a new play session on the server. */
interface Session {
  play: PlayResponse;
  versionId: string;
  startSeconds: number;
  /** The bitrate cap asked for ("lower quality"); MAX_BITRATE otherwise. */
  maxBitrate: number;
}

interface Opened {
  session: Session;
  /** Not as long as the file that ran before, or that the resume point is from. */
  otherLength: boolean;
}

interface StartOptions {
  versionId?: string | undefined;
  audioIndex?: number | undefined;
  subtitleIndex?: number | undefined;
  /** What ran before, and where it was; the resume point otherwise. */
  from?: Spot | undefined;
  maxBitrate?: number | undefined;
  /** A switch the user asked for: exactly this version, no fallback to another one. */
  explicit?: boolean;
}

/** Back and Stop: back in the app, or to the title's page when the player was opened directly. */
function useLeave(itemId: string): () => void {
  const router = useRouter();
  return () => {
    const target = backTarget(router.history.canGoBack(), itemId);
    if (target.kind === "history") router.history.back();
    else void router.navigate({ to: "/item/$id", params: { id: target.id }, replace: true });
  };
}

function WatchPage() {
  const tr = useT();
  const { id } = Route.useParams();
  const search = Route.useSearch();
  // Always fresh on open: the resume point may have moved since the detail page loaded it (another device, or this
  // one a moment ago), and the start position is chosen from it.
  const item = useQuery({ ...itemQuery(id), staleTime: 0, refetchOnMount: "always" });
  const leave = useLeave(id);
  useDocumentTitle(item.data ? `${item.data.name} · ${tr.t("player.title")}` : tr.t("player.title"));
  const ready = Boolean(item.data) && item.isFetchedAfterMount;

  return (
    <div className="fixed inset-0 z-[100] bg-black text-white">
      {!ready && !item.isError && <Status text={tr.t("player.preparing")} />}
      {item.isError && !item.data && (
        <>
          <Status text={errorText(item.error, tr)} spin={false} />
          <div aria-hidden="true" data-window-bar className="lg-window-edge" />
          <button
            type="button"
            aria-label={tr.t("player.back")}
            onClick={leave}
            className="lg-icon-btn lg-window-back absolute top-[max(16px,env(safe-area-inset-top))] left-4"
          >
            <ArrowLeft aria-hidden="true" />
          </button>
        </>
      )}
      {ready && item.data ? (
        <Player key={`${id}-${search.v ?? ""}`} item={item.data} wantVersion={search.v} restart={search.restart} />
      ) : null}
    </div>
  );
}

function Status({ text, spin = true }: { text: string; spin?: boolean }) {
  return (
    <div className="pointer-events-none absolute inset-0 grid place-items-center p-6 text-center" role="status">
      <div className="flex items-center gap-3 text-ink-2">
        {spin && <Loader2 aria-hidden="true" className="size-5 animate-spin motion-reduce:animate-none" />}
        <span>{text}</span>
      </div>
    </div>
  );
}

/** Ask the server to open one version. A stream lists its tracks only once Jellyfin has opened it: then the audio
 * language is chosen and, when needed, asked for once more. */
async function openVersion(
  item: ItemDetail,
  v: Version,
  opts: StartOptions,
  at: number,
  maxBitrate: number,
  prefer: readonly string[],
  caps: Caps,
): Promise<PlayResponse> {
  const resolved = resolvePrefer(prefer, item.originalLanguage);
  const profile = buildProfile(caps, maxBitrate) as unknown as Record<string, unknown>;
  const audioIndex = opts.audioIndex ?? pickAudio(v.audio, resolved) ?? undefined;
  const subtitleIndex = opts.subtitleIndex ?? pickSubtitle(v.audio, v.subtitles, audioIndex ?? null, prefer);
  const ask = (audio: number | undefined, subtitle: number) =>
    api.play(item.id, {
      mediaSourceId: v.id,
      ...(audio !== undefined ? { audioIndex: audio } : {}),
      subtitleIndex: subtitle,
      startTicks: Math.round(at * TICKS),
      profile,
      maxBitrate,
    });
  let play = await ask(audioIndex, subtitleIndex);
  const wanted = audioIndex === undefined ? pickAudio(play.audio, resolved) : null;
  if (wanted !== null && wanted !== play.audioIndex) {
    play = await ask(wanted, opts.subtitleIndex ?? pickSubtitle(play.audio, play.subtitles, wanted, prefer));
  } else if (v.subtitles.length === 0 && opts.subtitleIndex === undefined && play.subtitles.length > 0) {
    const sub = pickSubtitle(play.audio, play.subtitles, play.audioIndex, prefer);
    if (sub !== play.subtitleIndex && play.subtitles.find((s) => s.index === sub)?.url) {
      play = { ...play, subtitleIndex: sub };
    }
  }
  return play;
}

function Player({ item: opened, wantVersion, restart }: { item: ItemDetail; wantVersion?: string; restart?: boolean }) {
  const tr = useT();
  const { t } = tr;
  const qc = useQueryClient();
  const router = useRouter();
  const config = useConfig();
  const prefer = usePrefer(config.language.audio);
  const leave = useLeave(opened.id);
  // The title as it was when the player opened: a refetch (window focus, after a report) must not restart playback.
  const [item] = useState(opened);
  const video = useRef<HTMLVideoElement>(null);
  const hls = useRef<Hls | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  // The subtitle on screen. Kept apart from the session: switching a text subtitle only toggles a <track>.
  const [subtitleIndex, setSubtitleIndex] = useState(-1);
  const subtitleRef = useRef(-1);
  const [error, setError] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(t("player.preparing"));
  const [switching, setSwitching] = useState(false);
  // The running session's report state. `pos` is the last real playback position: tearing the stream down resets
  // currentTime to 0, and a stop at 0 would make Jellyfin forget the resume point.
  const live = useRef<{ started: boolean; stopped: boolean; last: number; pos: number } | null>(null);
  const caps = useRef(probeCaps());
  // The language list as it was when this title opened; switching the device preference mid-film changes nothing.
  const preferRef = useRef(prefer);
  const trRef = useRef(tr);
  useEffect(() => {
    trRef.current = tr;
  });
  // Each start or switch gets a number; an answer for an older one is dropped.
  const generation = useRef(0);
  const lastStart = useRef<StartOptions>({});
  // Where each version was left, for switching back to one of another length.
  const left = useRef<Spot[]>([resumeSpot(item, restart)]);
  // Files of different lengths were opened, so the position Jellyfin has may be another one's than the running file's.
  const otherLengths = useRef(false);
  useEffect(
    () => () => {
      generation.current += 1;
    },
    [],
  );

  const showSubtitle = useCallback((index: number) => {
    subtitleRef.current = index;
    setSubtitleIndex(index);
  }, []);

  /** The current playback position, read from the element while the session runs. */
  const position = useCallback((): number => {
    const r = live.current;
    const el = video.current;
    if (r && !r.stopped && el && el.readyState > 0) r.pos = el.currentTime;
    return r?.pos ?? 0;
  }, []);

  /**
   * Opens a version where it should start: where `from` is (the running version, else the resume point) if the two are
   * about as long. The file's length is only certain once it is open, so that can take a second try.
   */
  const openAt = useCallback(
    async (v: Version, opts: StartOptions): Promise<Opened> => {
      const from = opts.from ?? resumeSpot(item, restart);
      const maxBitrate = opts.maxBitrate ?? MAX_BITRATE;
      const secondsIn = (runtimeTicks: number | null) =>
        secondsFor({ versionId: v.id, runtimeTicks }, from, left.current);
      const open = (at: number) => openVersion(item, v, opts, at, maxBitrate, preferRef.current, caps.current);
      const before = left.current.findLast((s) => s.versionId === v.id);
      const guess = secondsIn(v.runtimeTicks ?? before?.runtimeTicks ?? null);
      let play = await open(guess);
      const startSeconds = secondsIn(play.runtimeTicks);
      if (startSeconds !== guess) play = await open(startSeconds);
      const fits = v.id === from.versionId || sameLength(play.runtimeTicks, from.runtimeTicks);
      return {
        session: { play, versionId: v.id, startSeconds, maxBitrate },
        otherLength: !fits && from.seconds > 0,
      };
    },
    [item, restart],
  );

  const show = useCallback(
    ({ session, otherLength }: Opened, from: Spot | undefined) => {
      if (from) left.current.push(from);
      if (otherLength) otherLengths.current = true;
      if (otherLength && session.startSeconds === 0) toast(trRef.current.t("player.otherLength"));
      showSubtitle(session.play.subtitleIndex);
      setSession(session);
    },
    [showSubtitle],
  );

  const start = useCallback(
    async (opts: StartOptions) => {
      const mine = ++generation.current;
      lastStart.current = opts;
      setError(null);
      const { t } = trRef.current;
      const prefs = preferRef.current;
      const list = versionsToTry(
        item.versions,
        opts.versionId ?? wantVersion,
        {
          prefer: prefs,
          originalLanguage: item.originalLanguage,
          caps: caps.current,
          runtimeTicks: item.runtimeTicks,
          last: item.lastVersion,
        },
        opts.explicit === true,
      );
      // Only files that may be another film: the title's page says so and lets the user pick one.
      if (list.length === 0 && item.versions.some((v) => v.unsure)) {
        void router.navigate({ to: "/item/$id", params: { id: item.id }, replace: true });
        return;
      }
      for (const [i, v] of list.entries()) {
        setPreparing(i === 0 ? t("player.preparing") : t("player.nextVersion"));
        try {
          const opened = await openAt(v, opts);
          if (mine !== generation.current) return;
          show(opened, opts.from);
          return;
        } catch (err) {
          if (mine !== generation.current) return;
          if (!opts.explicit && err instanceof ApiError && err.code === "version-unavailable") continue;
          setError(errorText(err, trRef.current));
          return;
        }
      }
      if (mine === generation.current) setError(t("player.noVersion"));
    },
    [item, wantVersion, openAt, show, router],
  );

  useEffect(() => {
    void start({});
  }, [start]);

  // One effect per opened stream: attach it (native HLS on Safari/iOS and wherever hls.js can't run, hls.js elsewhere,
  // `src` for direct), report start, every 10 s, on pause and seek, and stop when the stream goes, whether the page is
  // left inside the app, the tab closes or another stream replaces this one.
  useEffect(() => {
    // Captured here: on unmount React has cleared the ref before this cleanup runs.
    const el = video.current;
    if (!session || !el) return;
    const { play, startSeconds } = session;
    const c = caps.current;
    let cancelled = false;
    const r = { started: false, stopped: false, last: 0, pos: startSeconds };
    live.current = r;

    const begun = () => !r.started && justBegun(otherLengths.current, r.pos, play.runtimeTicks);
    const report = (event: ProgressRequest["event"], leaving = false): Promise<void> | undefined => {
      if (r.stopped) return undefined;
      // Read before the stream is torn down (that resets currentTime to 0); the cleanup below reports first.
      if (el.readyState > 0) r.pos = el.currentTime;
      if (event === "stop") r.stopped = true;
      const silent = isClip(play.runtimeTicks, item.runtimeTicks) || begun();
      const body = progressBody(event, play, r.pos, el.paused, subtitleRef.current, silent);
      // keepalive: the last report outlives the page.
      if (leaving) return api.progressOnLeave(item.id, body);
      return api.progress(item.id, body).catch(() => undefined);
    };

    const useHlsJs = play.hls && c.mse && !(c.nativeHls && c.browser === "webkit");
    if (useHlsJs) {
      // Loaded on first use, so the first page load stays small.
      void import("hls.js").then(({ default: HlsCtor }) => {
        if (cancelled) return;
        const h = new HlsCtor({ startPosition: startSeconds, maxBufferLength: 60, backBufferLength: 60 });
        hls.current = h;
        let networkRetries = 0;
        h.on(HlsCtor.Events.ERROR, (_e, data) => {
          if (!data.fatal) return;
          logClientError("warn", "player hls fatal", `${data.type} ${data.details}`);
          if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR) h.recoverMediaError();
          else if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR && networkRetries < 3) {
            // A dropped connection: try again where it stopped before giving up.
            networkRetries += 1;
            window.setTimeout(() => h.startLoad(), 2000 * networkRetries);
          } else setError(trRef.current.t("player.interrupted"));
        });
        h.on(HlsCtor.Events.FRAG_LOADED, () => {
          networkRetries = 0;
        });
        h.loadSource(play.url);
        h.attachMedia(el);
        h.on(HlsCtor.Events.MANIFEST_PARSED, () => void el.play().catch(() => undefined));
      });
    } else {
      // A file or native HLS stream the element can't load or decode: say so instead of a black screen.
      const onError = () => {
        if (cancelled) return;
        logClientError("warn", "player media error", `${play.method} ${el.error?.code ?? "?"}`);
        setError(trRef.current.t("player.failed"));
      };
      const onMeta = () => {
        // Direct play starts at 0; a native HLS stream from Jellyfin starts at `startTicks` already, so only a
        // stream that reports a position before it needs the jump.
        if (startSeconds > 0 && (!play.hls || el.currentTime + 1 < startSeconds)) el.currentTime = startSeconds;
        void el.play().catch(() => undefined);
      };
      el.addEventListener("error", onError, { once: true });
      el.addEventListener("loadedmetadata", onMeta, { once: true });
      el.src = play.url;
    }

    const onPlaying = () => {
      if (!r.started && !begun()) {
        r.started = true;
        void report("start");
      }
    };
    const onTime = () => {
      if (el.readyState > 0 && !r.stopped) r.pos = el.currentTime;
      if (!el.paused) onPlaying();
      const now = Date.now();
      if (r.started && now - r.last > 10_000) {
        r.last = now;
        void report("progress");
      }
    };
    const onPause = () => {
      if (r.started) void report("progress");
    };
    const onLeave = () => void report("stop", true);
    el.addEventListener("playing", onPlaying);
    el.addEventListener("timeupdate", onTime);
    el.addEventListener("pause", onPause);
    el.addEventListener("seeked", onPause);
    window.addEventListener("pagehide", onLeave);
    return () => {
      cancelled = true;
      el.removeEventListener("playing", onPlaying);
      el.removeEventListener("timeupdate", onTime);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("seeked", onPause);
      window.removeEventListener("pagehide", onLeave);
      // Stop before the source goes: Jellyfin stores the resume point and the server ends the transcode. Sent even
      // when playback never began, since the play session (and a transcode) exists from the play request on.
      const stopped = report("stop", true);
      // Lists and the detail page show the new resume point once the server has it.
      void Promise.resolve(stopped).finally(() => {
        void qc.invalidateQueries({ queryKey: ["home"] });
        void qc.invalidateQueries({ queryKey: ["item", item.id] });
      });
      if (live.current === r) live.current = null;
      hls.current?.destroy();
      hls.current = null;
      el.removeAttribute("src");
      el.load();
    };
  }, [session, item.id, item.runtimeTicks, qc]);

  // Text subtitles are <track>s; only the chosen one shows. Switching them needs no new stream.
  useEffect(() => {
    const el = video.current;
    if (!el || !session) return;
    for (const track of Array.from(el.textTracks)) {
      track.mode = track.id === `sub-${subtitleIndex}` ? "showing" : "disabled";
    }
  });

  const running = (): Spot | undefined =>
    session
      ? { versionId: session.versionId, runtimeTicks: session.play.runtimeTicks, seconds: position() }
      : undefined;

  /**
   * An explicit switch (audio, image subtitle, version, quality) at the current position. While a stream plays it
   * keeps playing (paused) until the new one is open; if the new one fails, it says so and carries on where it was.
   */
  const switchTo = async (opts: Omit<StartOptions, "explicit" | "from">) => {
    const current = session;
    const next: StartOptions = {
      ...opts,
      versionId: opts.versionId ?? current?.versionId,
      // A lowered quality stays across audio and subtitle switches, not across a version change.
      maxBitrate:
        opts.maxBitrate ??
        (current && current.maxBitrate !== MAX_BITRATE && !opts.versionId ? current.maxBitrate : undefined),
      from: running(),
      explicit: true,
    };
    const el = video.current;
    const v = item.versions.find((x) => x.id === next.versionId);
    if (!current || !el || error || !v) {
      await start(next);
      return;
    }
    const mine = ++generation.current;
    const wasPlaying = !el.paused;
    el.pause();
    setSwitching(true);
    try {
      const opened = await openAt(v, next);
      if (mine !== generation.current) return;
      lastStart.current = next;
      // The old session's cleanup reports its stop and ends its transcode.
      show(opened, next.from);
    } catch (err) {
      if (mine !== generation.current) return;
      toast(errorText(err, trRef.current));
      if (wasPlaying) void el.play().catch(() => undefined);
    } finally {
      if (mine === generation.current) setSwitching(false);
    }
  };

  const chooseSubtitle = (index: number) => {
    if (!session) return;
    const how = subtitleSwitch(session.play, subtitleIndex, index);
    if (how === "track") showSubtitle(index);
    else if (how === "restart")
      void switchTo({ subtitleIndex: index, audioIndex: session.play.audioIndex ?? undefined });
  };

  const chooseAudio = (index: number) => {
    if (!session || index === session.play.audioIndex) return;
    void switchTo({ audioIndex: index, subtitleIndex });
  };

  const chooseVersion = (versionId: string) => {
    if (session && versionId === session.versionId && !error) return;
    void switchTo({ versionId });
  };

  const retry = () => void start({ ...lastStart.current, from: running() ?? lastStart.current.from });

  const lowerCap = session ? lowerBitrate(LOWER_BITRATES, session.maxBitrate, session.play.bitrate) : null;
  // "Other version": the next one in the list after the current one, never one that may be another film.
  const others = item.versions.filter((v) => !v.unsure || v.id === session?.versionId);
  const versionIdx = session ? others.findIndex((v) => v.id === session.versionId) : -1;
  const otherVersion = others.length > 1 ? others[(versionIdx + 1) % others.length] : undefined;

  const episode = item.kind === "Episode" ? episodeLabel(item, tr) : null;
  const title = item.kind === "Episode" ? [item.seriesName, episode, item.name].filter(Boolean).join(" · ") : item.name;
  const current = session ? item.versions.find((v) => v.id === session.versionId) : undefined;
  const method = session
    ? session.play.method === "DirectPlay"
      ? t("player.methodDirect")
      : session.play.videoTranscode
        ? t("player.methodTranscode")
        : t("player.methodRemux")
    : null;

  return (
    <>
      {/* biome-ignore lint/a11y/useMediaCaption: subtitles are added as <track> children when the version has them */}
      <video ref={video} className="absolute inset-0 size-full bg-black" playsInline>
        {session?.play.subtitles
          .filter((s) => s.url)
          .map((s) => (
            <track
              key={`${session.play.playSessionId}-${s.index}`}
              id={`sub-${s.index}`}
              kind="subtitles"
              src={s.url ?? ""}
              srcLang={s.language ?? "und"}
              label={s.title ?? s.language ?? String(s.index)}
            />
          ))}
      </video>

      <PlayerControls
        video={video}
        title={title}
        badge={
          session
            ? [
                current ? versionShort(current, tr) : null,
                method,
                session.maxBitrate !== MAX_BITRATE ? t("player.lowered") : null,
              ]
                .filter(Boolean)
                .join(" · ")
            : null
        }
        ready={Boolean(session) && !error}
        runtime={session?.play.runtimeTicks ? session.play.runtimeTicks / TICKS : 0}
        audio={session?.play.audio ?? []}
        audioIndex={session?.play.audioIndex ?? null}
        subtitles={session?.play.subtitles ?? []}
        subtitleIndex={subtitleIndex}
        versions={item.versions}
        versionId={session?.versionId ?? null}
        prefer={prefer}
        originalLanguage={item.originalLanguage}
        onBack={leave}
        onAudio={chooseAudio}
        onSubtitle={chooseSubtitle}
        onVersion={chooseVersion}
      />

      {session && !error && !switching && (
        <StallHint
          video={video}
          hls={hls}
          itemId={item.id}
          play={session.play}
          onLower={lowerCap ? () => void switchTo({ maxBitrate: lowerCap }) : null}
          onOther={otherVersion ? () => void switchTo({ versionId: otherVersion.id }) : null}
        />
      )}
      {((!session && !error) || switching) && <Status text={preparing} />}
      {error && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center p-6 text-center">
          <div role="alert" className="pointer-events-auto rounded-xl bg-black/70 px-6 py-5">
            <p className="text-lg font-semibold">{error}</p>
            <button type="button" className="lg-btn lg-btn-glass lg-glass mt-4" onClick={retry}>
              {t("common.retry")}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
