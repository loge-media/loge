// Whether the server still takes this page's session. When it ends while a page is open (it ran out, or the password was
// changed elsewhere), the page asks for the login on top of itself (web/src/ui/sign-in.tsx): what was typed stays.
interface Session {
  /** the server refused a request for want of a session, and nobody signed in since */
  over: boolean;
  /** the question for the login is on screen */
  asks: boolean;
}

let now: Session = { over: false, asks: false };
let signIns = 0;
const listeners = new Set<() => void>();
const put = (s: Session) => {
  if (s.over === now.over && s.asks === now.asks) return;
  now = s;
  for (const f of listeners) f();
};

export const session = {
  get: () => now,
  subscribe: (f: () => void) => {
    listeners.add(f);
    return () => {
      listeners.delete(f);
    };
  },
  signedIn: () => {
    signIns += 1;
    put({ over: false, asks: false });
  },
  /** "Not now": a page that keeps asking the server does not bring the question back, something the user does will. */
  later: () => put({ ...now, asks: false }),
  /** Call it when a request starts, and what it returns when the server answered that there is no session. */
  watch: (reads: boolean) => {
    const at = signIns;
    return () => {
      // sent before the last sign-in: it says nothing about the session of now
      if (at === signIns) put({ over: true, asks: now.asks || !now.over || !reads });
    };
  },
};
