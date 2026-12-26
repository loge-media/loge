// One message to the user's own push service or webhook when a job stays red, works again or has a warning. Off unless
// loge.yaml has `notify.url`. The message names the job only: its detail may hold film titles, people or addresses.
import { type Config, loadConfig } from "./config.ts";
import { WARNING } from "./ctx.ts";
import { http } from "./http.ts";
import type { JobState } from "./jobs.ts";
import type { Store } from "./secrets.ts";

const KEY = "notify";
const DAY_MS = 24 * 60 * 60_000;

type Level = "red" | "warn" | "green";
interface Told {
  /** what the last message about this job said (green also without one, once a warning is gone) */
  level: Level;
  /** when a red one and one about a warning went out: neither again within a day */
  red?: string;
  warn?: string;
}
interface NotifyState {
  jobs?: Record<string, Told>;
  /** how the last message went, for `loge doctor` */
  last?: { at: string; ok: boolean; detail?: string };
}
export const notifyState = (store: Store) => store.get<NotifyState>(KEY) ?? {};

/** What a stored result amounts to; undefined for one that says nothing yet: skipped, or the first failure. */
function levelOf(s: JobState): Level | undefined {
  if (s.status === "failed") return (s.failures ?? 1) >= 2 ? "red" : undefined;
  if (s.status === "skipped") return undefined;
  return s.detail?.startsWith(WARNING) ? "warn" : "green";
}

/**
 * What to say about a job's new result, and what to remember once it is said. A single failure is not told: the next
 * try, 15 minutes later at most, often works. A job that goes back and forth says at most one red, one green and one
 * warning a day.
 */
export function messageFor(
  title: string,
  s: JobState,
  told: Told = { level: "green" },
  now = Date.now(),
): { told: Told; title?: string; text?: string } | undefined {
  const level = levelOf(s);
  if (!level || level === told.level) return undefined;
  const at = new Date(now).toISOString();
  // a time in the future is from a clock that was put right since
  const lately = (t?: string) => !!t && Math.abs(now - Date.parse(t)) < DAY_MS;
  const more = "The panel says more under Services, Jobs.";
  if (level === "red")
    return lately(told.red)
      ? undefined
      : {
          told: { ...told, level, red: at },
          title: `Loge: ${title} failed`,
          text: `The job "${title}" failed more than once in a row. ${more}`,
        };
  if (told.level === "red")
    return {
      told: { ...told, level, ...(level === "warn" ? { warn: at } : {}) },
      title: `Loge: ${title} works again`,
      text: `The job "${title}" works again${level === "warn" ? `, with a warning. ${more}` : "."}`,
    };
  if (level === "green") return { told: { ...told, level } };
  return lately(told.warn)
    ? undefined
    : {
        told: { ...told, level, warn: at },
        title: `Loge: ${title} has a warning`,
        text: `The job "${title}" has a warning. ${more}`,
      };
}

/** POST the text with a `Title` header, as most push services one can host take it. Returns why it did not arrive. */
export async function notify(
  url: string,
  title: string,
  text: string,
  timeoutMs = 10_000,
): Promise<string | undefined> {
  try {
    const to = new URL(url);
    const login =
      to.username || to.password ? `${decodeURIComponent(to.username)}:${decodeURIComponent(to.password)}` : "";
    to.username = "";
    to.password = "";
    const r = await http(to.href, {
      raw: text,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        Title: title,
        ...(login ? { Authorization: `Basic ${Buffer.from(login).toString("base64")}` } : {}),
      },
      timeoutMs,
      maxBytes: 100_000,
    });
    // neither the address nor the answer: both may hold the topic or a token
    return r.status >= 200 && r.status < 300 ? undefined : `the receiver answered ${r.status}`;
  } catch (e) {
    const code = ((e as Error).cause as NodeJS.ErrnoException | undefined)?.code;
    return `the receiver did not answer${code ? ` (${code})` : ""}`;
  }
}

/** After a job: tell the user if there is something new. Never throws, and a message that did not arrive goes again. */
export async function notifyJob(
  configPath: string,
  store: Store,
  job: { id: string; title: string },
  s: JobState,
  timeoutMs?: number,
): Promise<void> {
  try {
    let config: Config;
    try {
      config = loadConfig(configPath);
    } catch {
      return; // the job itself failed on this, and where to send it is not known
    }
    const state = notifyState(store);
    if (!config.notify) {
      // switched on again later, it starts afresh instead of telling about what was long ago
      if (state.jobs || state.last) store.set(KEY, undefined);
      return;
    }
    const m = messageFor(job.title, s, state.jobs?.[job.id]);
    if (!m) return;
    const problem = m.title && m.text ? await notify(config.notify.url, m.title, m.text, timeoutMs) : undefined;
    if (problem) console.error(`message about job ${job.id} not sent: ${problem}`);
    const last = { at: new Date().toISOString(), ok: !problem, ...(problem ? { detail: problem } : {}) };
    const now = notifyState(store);
    store.set(KEY, {
      jobs: problem ? now.jobs : { ...now.jobs, [job.id]: m.told },
      last: m.title ? last : now.last,
    } satisfies NotifyState);
  } catch (e) {
    console.error(`message about job ${job.id}: ${(e as Error).message}`);
  }
}
