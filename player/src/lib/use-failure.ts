// What could not be loaded (ui/empty-state.tsx, `Failed`) is asked for again by itself: the message stays while that goes
// on in the background, and goes once the server has answered.
import { useEffect, useRef, useState } from "react";
import { askAgainMs, mayPass } from "./errors.ts";

interface Asked {
  isError: boolean;
  isFetching: boolean;
  isSuccess: boolean;
  error: unknown;
}

export interface Failure {
  /** Null once it is there, and after "Try again" until that has failed, too. */
  error: unknown;
  /** The page asks by itself right now: nothing else on it changes for that. */
  quiet: boolean;
  /** "Try again". */
  retry: () => void;
}

const NONE = { of: "", error: null as unknown };

/**
 * The failure of `query` to show. `of`: what is asked for (a season, a search); the failure of another one is not shown.
 * `ask` asks again and never takes the place of a question that is under way.
 */
export function useFailure(of: string, query: Asked, ask: () => unknown): Failure {
  // Without it the message would go with every new try, and come back: a query without an answer starts at "pending".
  const [held, setHeld] = useState(NONE);
  const [quiet, setQuiet] = useState(false);
  const tries = useRef(0);
  const asking = useRef(ask);
  asking.current = ask;

  if (
    query.isError
      ? held.of !== of || held.error !== query.error
      : held.error !== null && (held.of !== of || query.isSuccess)
  )
    setHeld(query.isError ? { of, error: query.error } : NONE);
  const error = query.isError ? query.error : held.of === of && !query.isSuccess ? held.error : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: another question starts at the beginning
  useEffect(() => {
    tries.current = 0;
    setQuiet(false);
  }, [of, query.isSuccess]);

  const { isError, isFetching } = query;
  const passes = isError && mayPass(query.error);
  useEffect(() => {
    if (!isFetching) setQuiet(false);
    if (!passes || isFetching) return;
    const go = () => {
      // nobody looks: once somebody does
      if (document.hidden) return document.addEventListener("visibilitychange", go, { once: true });
      tries.current += 1;
      setQuiet(true);
      asking.current();
    };
    const timer = setTimeout(go, askAgainMs(tries.current));
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", go);
    };
  }, [passes, isFetching]);

  const retry = () => {
    setQuiet(false);
    setHeld(NONE);
    asking.current();
  };
  return { error, quiet, retry };
}
