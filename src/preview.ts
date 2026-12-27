// `loge apply --dry-run`: what an Apply would do to the containers right now. The decision about each container is the
// one Apply uses (`planContainer` and `planOff` in src/reconcile.ts). Read-only: Docker is only asked, no lock is taken,
// and nothing is written to the data folder (a secret that does not exist yet is made up and forgotten).
import { portClashes } from "./adopt/report.ts";
import { type Service, versions } from "./catalog.ts";
import { type Adoptable, type Config, isAdopted } from "./config.ts";
import { Secrets } from "./ctx.ts";
import { Docker } from "./docker.ts";
import { wantedServices } from "./engine.ts";
import { checkRelease } from "./installed.ts";
import { LockedError, lockHolder, lockProblem } from "./lock.ts";
import { hasNoted } from "./networks.ts";
import { ownImageMissing, ownImageName } from "./own-image.ts";
import { type Change, planContainer, planOff } from "./reconcile.ts";
import { Store } from "./secrets.ts";
import { applyProblem } from "./update.ts";

export interface Line {
  service: string;
  change: Change | "stop" | "remove" | "adopted";
  detail?: string;
}

export interface Preview {
  containers: Line[];
  /** images that are not on this host yet */
  pull: string[];
  /** why `loge apply` would stop before it changes anything */
  blocked?: string;
  notes: string[];
}

/** An image as a person knows it: Docker names Loge's own, and one whose tag has moved on, by its id only. */
const imageName = (ref: string): string => ownImageName(ref) ?? (ref.startsWith("sha256:") ? ref.slice(0, 19) : ref);

export async function preview(dataDir: string, config: Config, docker = new Docker()): Promise<Preview> {
  await docker.ping();
  const store = new Store(dataDir, { readOnly: true });
  const notes: string[] = [];

  const holder = lockHolder(dataDir);
  if (holder) notes.push(`${new LockedError(holder).message}. This list may catch it halfway.`);
  let blocked = applyProblem(dataDir) ?? lockProblem(dataDir);
  try {
    // it notes the release of a first install, which is not for a preview to do
    const refuse = await checkRelease(docker, dataDir, { get: (key) => store.get(key), set: () => {} });
    if (refuse)
      notes.push(
        "Nothing tells which release of Loge this install belongs to: `loge apply` would leave a service alone that needs another image.",
      );
  } catch (e) {
    blocked ??= (e as Error).message;
  }

  const wanted = await wantedServices(docker, config, new Secrets(store, config));
  const existing = await docker.listContainers("loge.managed=true");
  // Apply leaves a port out that something else has. From here only other containers show, not programs on the host.
  const strangers = (await docker.listContainers()).filter((c) => c.Labels["loge.managed"] !== "true");
  const clashes = portClashes(wanted, strangers, []);
  const planned = wanted.map((svc) => {
    const out = clashes.filter((c) => svc.front?.sites[c.port]).map((c) => c.port);
    return svc.front && out.length ? svc.front.without(new Set(out)) : svc;
  });
  for (const c of clashes)
    notes.push(
      `Port ${c.port} on this host is in use by container "${c.container}": \`loge apply\` would fail for ${c.service}${wanted.some((s) => s.front?.sites[c.port]) ? " and leave everything else running" : ""}. Stop that container or free the port first.`,
    );
  const line = (svc: Service): Line => {
    const { cur, change, offNetwork } = planContainer(svc, existing, (id) => hasNoted({ store }, id));
    const detail = {
      unchanged: undefined,
      connect: "back to the networks you connected it to",
      start: cur?.State === "created" ? "made earlier, but never started" : `is ${cur?.State} now`,
      recreate: offNetwork
        ? "is not on Loge's network"
        : cur?.Image === svc.spec.image
          ? "settings changed"
          : `new image: ${imageName(cur?.Image ?? "")} → ${imageName(svc.spec.image)}`,
      create: imageName(svc.spec.image),
    }[change];
    return { service: svc.id, change, ...(detail ? { detail } : {}) };
  };
  const containers = [
    ...Object.entries(config.adopt).map(
      ([id, a]): Line => ({
        service: id as Adoptable,
        change: "adopted",
        detail: `your container ${a?.container}: not recreated, not restarted`,
      }),
    ),
    ...planned.map(line),
    ...planOff(wanted, existing).map(
      ({ service, remove }): Line => ({
        service,
        change: remove ? "remove" : "stop",
        detail: remove
          ? "switched off; it has no data"
          : `${isAdopted(config, service) ? "you adopted your own" : "switched off"}; its data is kept`,
      }),
    ),
  ];

  // the storage check runs in the helper image, before any service
  const images = [...new Set([versions.images.helper as string, ...wanted.map((s) => s.spec.image)])];
  const there = await Promise.all(images.map((i) => docker.hasImage(i)));
  const noImage = config.plugins.includes("player") ? ownImageMissing() : undefined;
  if (noImage) notes.push(`The player is left out: ${noImage}.`);
  return { containers, pull: images.filter((_, i) => !there[i]), ...(blocked ? { blocked } : {}), notes };
}

export function formatPreview(p: Preview): string {
  const rows = p.containers.map((c) => [c.service, c.change, c.detail ?? ""]);
  const head = ["service", "change", "detail"];
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) =>
    r
      .map((c, i) => (i === 2 ? c : c.padEnd(w[i] ?? 0)))
      .join("  ")
      .trimEnd();
  const same = p.containers.filter((c) => c.change === "unchanged" || c.change === "adopted").length;
  const changes = p.containers.length - same;
  return [
    ...(p.blocked
      ? [`Apply would stop before it changes anything: ${p.blocked}`, "Without that, it would do this:", ""]
      : []),
    line(head),
    w.map((n) => "-".repeat(Math.min(n, 40))).join("  "),
    ...rows.map(line),
    "",
    `${changes ? `${changes} to change` : "no container to change"}, ${same} to leave as they are`,
    ...(p.pull.length ? [`Images to pull first: ${p.pull.join(", ")}`] : []),
    ...p.notes,
    "Not shown: the storage check before this, and the wiring steps after it (logins, libraries, connections between the services).",
    "This was a preview: nothing was changed.",
  ].join("\n");
}
