import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { ApiError, isSessionExpired, sessionLost } from "./api.ts";

export interface QueryClientHooks {
  /** Server-side failures worth a client-log line. 4xx and "offline" are expected and stay out of the logs. */
  onServerError?: (err: ApiError) => void;
}

export function createQueryClient(hooks: QueryClientHooks = {}): QueryClient {
  const handle = (error: unknown) => {
    if (error instanceof ApiError && (error.status >= 500 || error.code === "bad-response"))
      hooks.onServerError?.(error);
  };
  return new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        handle(error);
        // Asked for ahead (`CallOptions.ahead`), but by now a page waits for it.
        if (isSessionExpired(error) && query.isActive()) sessionLost();
      },
    }),
    mutationCache: new MutationCache({ onError: handle }),
    defaultOptions: {
      queries: {
        staleTime: 60_000,
        refetchOnWindowFocus: true,
        // 4xx answers won't change on a retry; network hiccups and 5xx get one more try.
        retry: (count, error) => count < 1 && !(error instanceof ApiError && error.status >= 400 && error.status < 500),
      },
      mutations: { retry: 0 },
    },
  });
}
