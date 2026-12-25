/**
 * A pnpm lockfile without the workspace projects that are not there. With node-linker=hoisted (the Windows build) pnpm
 * installs what every project in the lockfile depends on, whatever --filter says: AIOStreams' lockfile names its docs
 * site, which is not in the runtime, and through it Next.js and sharp, with libvips (LGPL-3.0) in its Windows build.
 */
export function withoutAbsent(
  lock: string,
  present: (project: string) => boolean,
): { lock: string; dropped: string[] } {
  const start = lock.indexOf("\nimporters:\n");
  const end = lock.indexOf("\npackages:\n");
  if (start < 0 || end < start) throw new Error("a lockfile without importers and packages");
  const from = start + "\nimporters:\n".length;
  const dropped: string[] = [];
  const kept = lock
    .slice(from, end)
    .split(/^(?= {2}\S)/m)
    .filter((part) => {
      const name = /^ {2}(\S+):/.exec(part)?.[1];
      if (!name || name === "." || present(name)) return true;
      dropped.push(name);
      return false;
    });
  return { lock: lock.slice(0, from) + kept.join("") + lock.slice(end), dropped };
}
