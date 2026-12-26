// Linux: whether pkexec can ask for the password here, before Loge ends for an update. pkexec runs with
// --disable-internal-agent (program.ts), so the dialog comes from the desktop's polkit agent. Without one, pkexec ends at
// once with 127, after Loge was stopped and its data copied, and the old version opens again. Asked over the system bus
// (busctl) and with pkcheck; nothing here asks for the password itself.
import { run } from "./program.ts";

/** The action in io.github.loge-media.desktop.policy. */
export const ACTION = "io.github.loge-media.desktop.update";

type Run = typeof run;

const NO_AGENT =
  "Nothing on this computer can ask for your password now: no polkit agent runs in your session. Start the one of your " +
  "desktop (for example polkit-gnome or lxpolkit) and try again, or install the package from the release page yourself";
/** For all asks together: the panel's handler waits for them, and Loge answers its own controls within 5 s. */
const BUDGET_MS = 4000;

/**
 * Why pkexec could not ask for the password, when that is certain; undefined when it can, or when it cannot be told (no
 * busctl, no login session, an answer of another kind): then the update goes as before.
 */
export function cannotAsk(o: { run?: Run; pid?: number; budgetMs?: number } = {}): string | undefined {
  const call = o.run ?? run;
  const end = Date.now() + (o.budgetMs ?? BUDGET_MS);
  /** what is left of the time; nothing left counts as an answer that says nothing */
  const left = () => Math.max(1, end - Date.now());
  const bus = (...args: string[]) => {
    const ms = left();
    const r = call("busctl", ["--system", "--json=short", `--timeout=${Math.ceil(ms / 1000)}`, ...args], ms);
    if (!r.ok) return { error: r.err };
    // a method without an answer prints nothing
    if (!r.out.trim()) return { data: undefined };
    try {
      return { data: (JSON.parse(r.out) as { data?: unknown }).data };
    } catch {
      return { error: "not JSON" };
    }
  };
  const pid = String(o.pid ?? process.pid);
  const login1 = ["org.freedesktop.login1", "/org/freedesktop/login1"];
  const path = bus("call", ...login1, "org.freedesktop.login1.Manager", "GetSessionByPID", "u", pid).data;
  if (!Array.isArray(path) || typeof path[0] !== "string") return undefined;
  const id = bus("get-property", login1[0] as string, path[0], "org.freedesktop.login1.Session", "Id").data;
  if (typeof id !== "string" || !id) return undefined;

  // Without -u pkcheck asks nobody: 0 allowed as it is, 2 only with the password. 1 "not allowed" is no certain answer:
  // pkexec gives polkit details (the program) that a rule of the computer may look at, and only root may pass them, so
  // pkcheck cannot (tried on 2026-12-26); pkexec says it itself then. Not CheckAuthorization for the session over the bus:
  // polkitd 126 ends with SIGABRT on that (tried on 2026-12-26).
  const check = call("pkcheck", ["--action-id", ACTION, "--process", pid], left()).status;
  if (check !== 2) return undefined;
  if (end <= Date.now()) return undefined;
  const authority = ["org.freedesktop.PolicyKit1", "/org/freedesktop/PolicyKit1/Authority"];
  const iface = "org.freedesktop.PolicyKit1.Authority";
  const session = ["unix-session", "1", "session-id", "s", id];
  // An agent of the session is the only one that can answer. polkit takes one per session: a second registration is
  // refused while one is there. When it is taken, nobody was there; busctl ends at once, and with its connection polkit
  // forgets the registration again.
  const probe = bus(
    "call",
    ...authority,
    iface,
    "RegisterAuthenticationAgent",
    "(sa{sv})ss",
    ...session,
    "C",
    "/io/github/loge_media/desktop/probe",
  );
  if (!("error" in probe)) return NO_AGENT;
  return undefined; // "already exists" for the session's agent, or an answer that says nothing certain
}
