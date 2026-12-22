// Signals on Linux and macOS, where each service leads its own process group.

/** Signal a service and everything it started (ffmpeg). */
export function signal(pid: number, _started: string | undefined, sig: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(-pid, sig);
  } catch (e) {
    // nobody left; macOS says EPERM when all that is left waits to be collected
    if (!["ESRCH", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
  }
}
