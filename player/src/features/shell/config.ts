import { queryOptions, useQuery } from "@tanstack/react-query";
import type { Feature, PublicConfig } from "../../../../src/player/contracts.ts";
import { api } from "../../lib/api.ts";
import { meQueryOptions } from "../auth/session.ts";

export const configQueryOptions = queryOptions({
  queryKey: ["config"],
  queryFn: ({ signal }): Promise<PublicConfig> => api.config({ signal }),
  staleTime: 5 * 60_000,
});

/**
 * The public settings, without the features the signed-in profile may not use; the root route has loaded them before
 * anything renders.
 */
export function useConfig(): PublicConfig {
  const { data } = useQuery(configQueryOptions);
  const { data: me } = useQuery({ ...meQueryOptions, enabled: false });
  if (!data) throw new Error("config not loaded");
  if (!me || (me.requests && me.keep)) return data;
  return { ...data, features: data.features.filter((f) => (f !== "requests" && f !== "keep") || me[f]) };
}

export function useFeature(feature: Feature): boolean {
  return useConfig().features.includes(feature);
}
