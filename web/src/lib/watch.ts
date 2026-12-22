// On to the player from a page of the panel (Loge Desktop).
import { useNavigate } from "@tanstack/react-router";
import { WATCH } from "./window-bar.ts";

let asked = false;
/** Whether the way to the player was asked for here, in the panel, and not by a link from another site. Asks once. */
export function wasAsked(): boolean {
  const was = asked;
  asked = false;
  return was;
}

export function useWatch(): () => void {
  const nav = useNavigate();
  return () => {
    asked = true;
    void nav({ to: "/open", hash: WATCH.split("#")[1] });
  };
}
