import { extendTailwindMerge } from "tailwind-merge";

// Teach tailwind-merge the Kino theme names from styles.css; otherwise `text-display` counts as a colour and
// cn("text-ink-2", "text-display") would drop the colour.
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ["display"],
      radius: ["pill"],
      shadow: ["card", "poster", "pop", "glass"],
      "font-weight": ["strong", "heavy"],
      tracking: ["snug", "mono", "eyebrow"],
    },
  },
});

type ClassValue = string | false | null | undefined;

export function cn(...classes: ClassValue[]): string {
  return twMerge(classes.filter(Boolean).join(" "));
}
