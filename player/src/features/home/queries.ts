import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api.ts";

export const homeQuery = queryOptions({
  queryKey: ["home"],
  queryFn: ({ signal }) => api.home({ signal }),
  staleTime: 60_000,
});
