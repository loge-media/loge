// What a smoke test needs around a container it starts: a port that is free, and a wait that stops the moment the
// container has ended instead of running out its time (#261).
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";

/** A port nobody listens on now, as the system hands it out. On every address: the container runs on the host's network. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(0, ok);
  });
  const address = server.address();
  await new Promise((ok) => server.close(ok));
  if (!address || typeof address === "string") throw new Error("no free port");
  return address.port;
}

/** Why the container is not running, or undefined while it runs. */
export function containerEnded(id: string): string | undefined {
  let state: string;
  try {
    state = execFileSync("docker", ["inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", id], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return "the container is gone";
  }
  const [status, code] = state.split(" ");
  return status === "running" || status === "created" ? undefined : `it is ${status}, exit code ${code}`;
}

export interface Wait<T> {
  /** One try: the answer, or undefined when it is not there yet. */
  ready: () => Promise<T | undefined>;
  /** Why waiting makes no sense any more, or undefined. Asked before every try. */
  ended: () => string | undefined;
  what: string;
  ms: number;
  /** between two tries */
  pause?: number;
}

/** Tries until `ready` answers, `ended` gives a reason, or `ms` have passed. */
export async function waitForStart<T>({ ready, ended, what, ms, pause = 1_000 }: Wait<T>): Promise<T> {
  // by the clock: a refused try takes a moment, one that hangs takes as long as it is let
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const why = ended();
    if (why) throw new Error(`${what} ended while starting: ${why}`);
    const answer = await ready();
    if (answer !== undefined) return answer;
    await new Promise((ok) => setTimeout(ok, pause));
  }
  throw new Error(`${what} did not start within ${ms / 1000} s`);
}
