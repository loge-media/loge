// Small line icons, drawn here: a character like ✓ or 📁 is a box on systems whose fonts lack it, and Geist has neither.
const PATHS = {
  check: "M5 12.5l4.5 4.5L19 7.5",
  cross: "M6.5 6.5l11 11M17.5 6.5l-11 11",
  up: "M12 19V5M6 11l6-6 6 6",
  down: "M12 5v14M6 13l6 6 6-6",
  folder: "M3.5 7.5a2 2 0 0 1 2-2h3.6l2 2.5h7.4a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z",
  back: "M9 14L4 9l5-5M4 9h10a6 6 0 0 1 6 6v5",
};

export const Icon = (p: { name: keyof typeof PATHS }) => (
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
    <path d={PATHS[p.name]} />
  </svg>
);
