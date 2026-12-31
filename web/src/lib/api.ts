// Typed API client: Hono RPC over the server's route types, plus TanStack Query keys for what pages share.
import { queryOptions } from "@tanstack/react-query";
import { hc, type InferResponseType } from "hono/client";
import type { AppType } from "../../../src/panel/api.ts";
import { session } from "./session.ts";

/**
 * The API token: the second value the panel's API wants next to the session cookie. It comes with the answer to a
 * sign-in and lives in this origin's localStorage, where no other port of this host can read it (the cookie, which a
 * browser sends to every port, is not enough by itself).
 */
export const TOKEN_KEY = "loge.api-token";
export const TOKEN_HEADER = "X-Loge-Token";
export const apiToken = {
  get: (): string => {
    try {
      return localStorage.getItem(TOKEN_KEY) ?? "";
    } catch {
      return "";
    }
  },
  set: (t: string | null | undefined) => {
    try {
      if (t) localStorage.setItem(TOKEN_KEY, t);
      else localStorage.removeItem(TOKEN_KEY);
    } catch {}
    if (t) session.signedIn();
  },
};

/** What the server says to a request without a session (requireUser in src/panel/api.ts). */
export const NO_SESSION = "login required";

export const api = hc<AppType>("/api", {
  headers: () => ({ [TOKEN_HEADER]: apiToken.get() }),
  fetch: async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const ended = session.watch((init?.method ?? "GET") === "GET");
    const res = await fetch(input, init);
    if (res.status === 401 && (await errorOf(res.clone())).message === SIGNED_OUT) ended();
    return res;
  },
});

/** A non-2xx answer: the server's message, and the status for callers that treat some of them differently. */
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const SIGNED_OUT = "You were signed out before this went through. Sign in, then try again.";

/** The error of a non-2xx answer: the server's `{error}` message, or the status where there is none. */
export async function errorOf(res: { status: number; json(): Promise<unknown> }): Promise<ApiError> {
  let msg = `${res.status}`;
  try {
    msg = ((await res.json()) as { error?: string }).error ?? msg;
  } catch {}
  return new ApiError(res.status, res.status === 401 && msg === NO_SESSION ? SIGNED_OUT : msg);
}

/** Await a Hono RPC call, throw the server's `{error}` message on a non-2xx answer. */
export async function call<R extends { ok: boolean; status: number; json(): Promise<unknown> }>(
  p: Promise<R>,
): Promise<Awaited<ReturnType<R["json"]>>> {
  const res = await p;
  if (!res.ok) throw await errorOf(res);
  return (await res.json()) as Awaited<ReturnType<R["json"]>>;
}

export const stateQuery = queryOptions({
  queryKey: ["state"],
  queryFn: () => call(api.state.$get()),
  staleTime: 5_000,
});

export const configQuery = queryOptions({
  queryKey: ["config"],
  queryFn: () => call(api.config.$get()),
});

/** The scan for media containers already on this host ("Existing stack"); the wizard's steps depend on it. */
export const adoptQuery = queryOptions({
  queryKey: ["adopt"],
  queryFn: () => call(api.adopt.$get()),
  staleTime: 60_000,
});

/** The sites Loge publishes, with their host ports. They follow the plugins and what was adopted. */
export const targetsQuery = queryOptions({
  queryKey: ["access", "targets"],
  queryFn: () => call(api.access.targets.$get()),
  retry: false,
});

/** Who holds ports 80/443, a reverse proxy on this host, and the host's LAN address (asked once per visit). */
export const frontQuery = queryOptions({
  queryKey: ["access", "front"],
  queryFn: () => call(api.access.front.$get()),
  // short: "address unknown" may only mean that Docker was slow or the helper image was not there yet
  staleTime: 60_000,
  retry: false,
});

export type ConfigResponse = InferResponseType<typeof api.config.$get, 200>;
export type Cfg = ConfigResponse["config"];
export type ConfigPatch = Parameters<typeof api.config.$put>[0]["json"];
export type RunSummary = NonNullable<InferResponseType<typeof api.run.$get, 200>["last"]>;

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
