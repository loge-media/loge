// Unpacks and checks a new program (program.ts) in a thread of its own: that takes minutes on Windows, and waits for other
// programs all the time, while the panel and the player must go on answering.
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { type Install, stage } from "./program.ts";

type Args = [i: Install, pkg: string, version: string, work: string];

export function stageApart(signal: AbortSignal, ...args: Args): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { stage: args } });
    signal.addEventListener("abort", () => void w.terminate(), { once: true });
    w.once("message", (m: { staged?: string; error?: string }) =>
      m.error === undefined ? resolve(m.staged) : reject(new Error(m.error)),
    );
    w.once("error", reject);
    w.once("exit", () => reject(new Error("unpacking the new version was stopped")));
  });
}

const task = (workerData as { stage?: Args } | null)?.stage;
if (!isMainThread && task)
  try {
    parentPort?.postMessage({ staged: stage(...task) });
  } catch (e) {
    parentPort?.postMessage({ error: (e as Error).message });
  }
