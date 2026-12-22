// The image's HEALTHCHECK (Dockerfile): asks the panel's GET /api/health. The one-shot commands of the same image
// (`docker run … apply`, `doctor`, `export`, the update helper's `swap`) have no panel; for them the check passes, so a
// long apply or swap is not shown as "unhealthy". Kept free of Loge's other modules: it runs every 30 s.
import { readFileSync } from "node:fs";

const ONE_SHOT = new Set(["apply", "doctor", "job", "adopt", "swap", "export", "import", "password"]);

/** Whether the process with this /proc/<pid>/cmdline runs a Loge command other than `serve`. */
export function oneShot(cmdline: string): boolean {
  const args = cmdline.split("\0");
  const main = args.findIndex((a) => a.endsWith("/main.ts"));
  return main >= 0 && args.slice(main + 1).some((a) => ONE_SHOT.has(a));
}

export async function healthy(port: number, fetcher: typeof fetch = fetch): Promise<boolean> {
  try {
    const r = await fetcher(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(4000) });
    return r.ok;
  } catch {
    return false;
  }
}

if (process.argv[1]?.endsWith("/healthcheck.ts")) {
  let cmdline = "";
  try {
    cmdline = readFileSync("/proc/1/cmdline", "utf8");
  } catch {}
  // same default as PANEL_PORT in src/access.ts
  const ok = oneShot(cmdline) || (await healthy(Number(process.env.LOGE_PORT ?? 8080)));
  process.exit(ok ? 0 : 1);
}
