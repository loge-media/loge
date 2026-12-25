// Loge can be found in the home network (docs/player.md §2.4.2): the controller's side of the container `loge-discovery`,
// which runs `loge announce` (src/announce/). Whether this host can do it at all, and how it goes.
// The container is a convenience: nothing about it ever fails a run, and Loge works without it.
import { type AnnounceState, AnnounceStateSchema, STATE_FILE } from "./announce/state.ts";
import type { Config } from "./config.ts";
import { type Ctx, type StepResult, WARNING } from "./ctx.ts";
import type { Docker } from "./docker.ts";

export const DISCOVERY = "discovery";

type Info = Awaited<ReturnType<Docker["info"]>>;

/** Why a container on the "host's" network is not in the home network here, or undefined where it is. */
export function noHomeNetwork(info: Pick<Info, "OperatingSystem" | "KernelVersion" | "Name" | "SecurityOptions">) {
  const os = info.OperatingSystem ?? "";
  const inside = (what: string) => `${what} runs its containers in a virtual machine of its own, which hides them`;
  if (/docker desktop/i.test(os)) return inside("Docker Desktop");
  if (/orbstack/i.test(os)) return inside("OrbStack");
  if (/^(colima|lima-)/i.test(info.Name ?? "")) return inside("Docker here");
  if (/microsoft/i.test(info.KernelVersion ?? "")) return inside("Windows (WSL)");
  if (info.SecurityOptions?.some((o) => /rootless/.test(o)))
    return "Docker runs without root rights here, and its containers have a network of their own";
  return undefined;
}

let host: { problem?: string } | undefined;

/** Look at the host once per process: planning (`services()`) cannot wait for it. */
export async function lookAtHost(docker: Pick<Docker, "info">): Promise<void> {
  if (!host) host = { problem: noHomeNetwork(await docker.info()) };
}

/** Why Loge cannot be found from this host; undefined when it can, or while nobody has looked. */
export const hostProblem = (): string | undefined => host?.problem;

/** Tests only. */
export function setHostForTest(problem: string | undefined | null): void {
  host = problem === null ? undefined : { problem };
}

export interface Discovery {
  /** starting: the container runs and has not said anything yet. missing: it is on, and there is no container (yet) */
  state: AnnounceState["state"] | "off" | "unsupported" | "starting" | "missing";
  /** one or two sentences for people */
  text: string;
  addresses: string[];
}

const BY_HAND = "Loge works as before; in the app, type the server's address.";

const TEXT: Record<AnnounceState["state"], string> = {
  on: "Loge's apps find this server by themselves in your home network.",
  taken: `Another program on this host keeps the port for it (UDP 5353) to itself, so the apps do not find Loge by themselves. ${BY_HAND} Loge tries again every half minute.`,
  "no-network": `This host has no address of a home network (like 192.168.1.10), so there is nobody to tell. ${BY_HAND}`,
  failed: `The apps do not find Loge by themselves right now. ${BY_HAND} Loge tries again every half minute.`,
};

/** How it goes, read from the running container. Never throws. */
export async function discovery(
  docker: Pick<Docker, "info" | "inspect" | "exec">,
  config: Pick<Config, "access">,
): Promise<Discovery> {
  if (!config.access.discovery) return { state: "off", text: `Switched off. ${BY_HAND}`, addresses: [] };
  await lookAtHost(docker).catch(() => undefined);
  const problem = hostProblem();
  if (problem)
    return {
      state: "unsupported",
      text: `The search does not work on this computer: ${problem}. ${BY_HAND}`,
      addresses: [],
    };
  const name = `loge-${DISCOVERY}`;
  try {
    const c = await docker.inspect(name);
    if (!c?.State.Running)
      return { state: "missing", text: `Its container (${name}) is not running. ${BY_HAND}`, addresses: [] };
    const read = await docker.exec(c.Id, ["cat", STATE_FILE]);
    if (read.code !== 0) return { state: "starting", text: "Starting.", addresses: [] };
    const s = AnnounceStateSchema.parse(JSON.parse(read.output));
    return {
      state: s.state,
      text: s.error && s.state === "failed" ? `${TEXT.failed} (${s.error})` : TEXT[s.state],
      addresses: s.addresses,
    };
  } catch (e) {
    return { state: "failed", text: `${TEXT.failed} (${(e as Error).message})`, addresses: [] };
  }
}

/** The line of a run: a warning at most. Waits a moment for a container that was just started. */
export async function discoveryResult(
  ctx: Pick<Ctx, "docker" | "config">,
  waitMs = 5_000,
  everyMs = 500,
): Promise<StepResult> {
  const end = Date.now() + waitMs;
  let d = await discovery(ctx.docker, ctx.config);
  while (d.state === "starting" && Date.now() < end) {
    await new Promise((r) => setTimeout(r, everyMs));
    d = await discovery(ctx.docker, ctx.config);
  }
  const fine = d.state === "on" || d.state === "unsupported";
  return { service: DISCOVERY, step: "home network", status: "ok", detail: fine ? d.text : `${WARNING}${d.text}` };
}
