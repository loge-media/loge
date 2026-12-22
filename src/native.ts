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
  /**
   * The way to the player for this user's browser: its address, with a one-time code unless the browser's cookies hold a
   * session already, or what it still waits for. Rejects when it cannot start.
   */
  watch(user: string, cookies: Record<string, string>): Promise<{ url: string } | { waits: string }>;
  /** sign the browser in to Jellyfin; replaced in tests */
  jellyfinSession?: (user: string, device: { id: string; name: string }) => Promise<JellyfinSession>;
}
