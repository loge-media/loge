// The seam between Loge's shared code (configuration, wiring, panel) and Loge Desktop, where the services are processes
// of this user instead of containers (src/desktop). Types only, so the server edition loads nothing of the desktop's.
import type { Config } from "./config.ts";
import type { Ctx } from "./ctx.ts";
import type { RunResult } from "./engine.ts";
import type { JellyfinSession } from "./panel/sso.ts";

/** What a wiring step may do with a service that is a process of Loge's own (`Ctx.native`; unset with Docker). */
export interface NativeServices {
  restart(service: string): Promise<void>;
  /** the folder the service keeps its data in, as the service itself sees it */
  dataDir(service: string): string;
  /** the player's listener for its settings and hand-offs (src/player/routes/internal.ts) */
  playerInternal: string;
}

export interface NativeService {
  id: string;
  plugin: string;
  state: "running" | "starting" | "stopped" | "failed";
  /** for people: "up since …", why it is not running */
  status: string;
  version: string;
  port: number;
  /** health path on the port */
  health: string;
}

/** Loge Desktop's own updates (src/desktop/update/updater.ts), as the panel shows them. */
export interface UpdateInfo {
  version: string;
  channel: "stable" | "beta";
  /** new versions are downloaded without being asked; installing one always asks */
  auto: boolean;
  /** false: this build knows no key to check a release with, so it looks for none */
  trusted: boolean;
  /** why Loge cannot replace itself here */
  cannot?: string;
  /** where all releases are */
  page: string;
  checked?: string;
  /** why the last check or download failed */
  problem?: string;
  /** a newer release that was published without its signature: Loge does not take it */
  unsigned?: string;
  /**
   * new: not checked yet. current: nothing newer. offered: there is one. ready: it is downloaded and checked. agreed: it is
   * installed at the next start.
   */
  phase: "new" | "current" | "checking" | "offered" | "downloading" | "ready" | "agreed";
  offer?: {
    version: string;
    channel: "stable" | "beta";
    created: string;
    /** Markdown */
    changes: string;
    page: string;
    /** unset: the release has no package for this system */
    size?: number;
  };
  progress?: { done: number; total: number };
  /** why this very version was taken back when it was tried */
  refused?: string;
  /** how the last update ended, until the user has seen it */
  last?: {
    kind: "update" | "back";
    from: string;
    to: string;
    at: string;
    result: "done" | "reverted" | "aborted";
    reason?: string;
  };
  /** the version before the last update, while it can come back */
  back?: { version: string; until: string };
}

export interface NativeUpdates {
  info(): UpdateInfo;
  check(): Promise<void>;
  set(s: { channel?: "stable" | "beta"; auto?: boolean }): void;
  download(): Promise<void>;
  cancel(): void;
  approve(reopen: boolean): void;
  back(reopen: boolean): void;
  later(): void;
  dismiss(): void;
}

/** What the panel asks of the desktop edition instead of Docker. */
export interface NativeHost {
  run(config: Config, log: (m: string) => void, owner: string): Promise<RunResult>;
  ctx(config: Config, log: (m: string) => void): Promise<Ctx>;
  /** resolves once the service answers; rejects when it cannot start */
  ready(service: string): Promise<void>;
  list(): NativeService[];
  logs(service: string, tail: number): string;
  restart(service: string): Promise<void>;
  /** trade a one-time ticket from the launcher for the only account's session (its Set-Cookie headers) */
  redeem(ticket: string, request: Headers): Promise<Headers | undefined>;
  /** stop the services, then Loge itself */
  quit(): void;
  /** stop everything, then start again; `window`: Loge's own window is there and does that */
  reopen(window: boolean): void;
  updates: NativeUpdates;
  /**
   * The way to the player for this user's browser: its address, with a one-time code unless the browser's cookies hold a
   * session already, or what it still waits for. Rejects when it cannot start.
   */
  watch(user: string, cookies: Record<string, string>): Promise<{ url: string } | { waits: string }>;
  /** sign the browser in to Jellyfin; replaced in tests */
  jellyfinSession?: (user: string, device: { id: string; name: string }) => Promise<JellyfinSession>;
}
