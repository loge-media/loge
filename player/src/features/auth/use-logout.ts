import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { currentT } from "../../i18n/index.ts";
import { ApiError, api, isSessionExpired } from "../../lib/api.ts";
import { clearPreviews } from "../item/preview.ts";
import { toast } from "../shell/toast-store.ts";
import { markSignedOut } from "./session.ts";

export function useLogout() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: async () => {
      try {
        await api.logout();
      } catch (err) {
        // Already signed out (expired, revoked): that is the goal anyway.
        if (!isSessionExpired(err)) throw err;
      }
    },
    onSuccess: async () => {
      markSignedOut();
      // Leave the shell first: clearing while it is mounted would make its `me` observer refetch (and 401).
      await navigate({ to: "/login", replace: true });
      clearPreviews();
      queryClient.removeQueries({ queryKey: ["auth"] });
      // The sign-in page is up by now and asks for the household's profiles: that query is its own, not the session's.
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== "config" && q.queryKey[0] !== "profiles" });
    },
    onError: (err) => {
      const { t } = currentT();
      toast(err instanceof ApiError && err.code === "network" ? t("user.signOutOffline") : t("user.signOutFailed"));
    },
  });
}
