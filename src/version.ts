// Dotted-version compare ("0.26.30.2" > "0.26.27.0", "1.43" < "1.47"); missing parts count as 0. A pre-release comes
// before its version, as in SemVer: "0.3.0-rc.1" < "0.3.0-rc.2" < "0.3.0" < "0.3.1". Build metadata ("+…") does not count.

/** A version as Loge writes it: numbers with dots, maybe a pre-release ("0.3.0-rc.1"). */
export const VERSION_TEXT = /^\d+(\.\d+)*(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

const numeric = (s: string) => /^\d+$/.test(s);

export function cmpVersion(a: string, b: string): number {
  const [ca = "", ra] = split(a);
  const [cb = "", rb] = split(b);
  const pa = ca.split(".").map(Number);
  const pb = cb.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  // the same numbers: a version without a pre-release is the newer one
  if (ra === undefined || rb === undefined) return ra === undefined ? (rb === undefined ? 0 : 1) : -1;
  const [p, q] = [ra.split("."), rb.split(".")];
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    const [m, n] = [p[i], q[i]];
    // more identifiers, all the others equal: the later one
    if (m === undefined || n === undefined) return m === undefined ? -1 : 1;
    if (m === n) continue;
    if (numeric(m) && numeric(n)) return Number(m) - Number(n);
    // numbers come before words
    if (numeric(m) !== numeric(n)) return numeric(m) ? -1 : 1;
    return m < n ? -1 : 1;
  }
  return 0;
}

/** The numbers and the pre-release, without build metadata. */
function split(v: string): [string, string | undefined] {
  const plain = v.split("+", 1)[0] ?? "";
  const at = plain.indexOf("-");
  return at < 0 ? [plain, undefined] : [plain.slice(0, at), plain.slice(at + 1)];
}
