// Containers: pinned images, the spec hash that decides on a recreate, and the Docker spec. Which services exist comes
// from the plugin manifests (src/plugins).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ContainerSpec } from "./docker.ts";

export const versions = JSON.parse(readFileSync(new URL("../versions.json", import.meta.url), "utf8")) as {
  loge: string;
  images: Record<string, string>;
  jellyfinPlugins: Record<string, { name: string; version: string; repository: string }>;
};

export const NETWORK = "loge";

export interface Service {
  id: string;
  plugin: string;
  /** container port the service listens on */
  port?: number;
  hostPort?: number;
  /** the host port Caddy serves this service on (UX4); the container itself publishes none then */
  lanPort?: number;
  /** extra host port → container port bindings (Caddy needs 80 and 443); "address:port" binds one host address only */
  ports?: Record<string, string>;
  /** HTTP path that answers 2xx when the service is up; undefined = "container running" is enough */
  health?: string;
  /** named volumes (created by Loge) that must belong to this uid:gid before the first start */
  ownVolumes?: string;
  /** on the host's own network instead of Loge's: `loge-discovery` and no other (`containerSpec` refuses) */
  hostNetwork?: boolean;
  /** Loge runs without it: whatever goes wrong with its container is a warning, never a failed run */
  optional?: boolean;
  /** Caddy: the way in to all others. Its old container goes only once the new one runs (src/front-door.ts) */
  front?: {
    /** host port → the service it is for ("panel" for the panel's); none for 80 and 443, which are for all */
    sites: Record<number, string>;
    /** the same without these host ports, for as long as something else on the host has them */
    without: (ports: ReadonlySet<number>) => Service;
  };
  spec: Omit<ContainerSpec, "labels" | "network" | "aliases" | "name">;
}

/** The one service that may be on the host's network: mDNS does not leave a Docker network. */
const ON_HOST_NETWORK = "discovery";

export const vol = (svc: string, what = "config") => `loge-${svc}-${what}`;

/**
 * The pinned image of a service. Only images listed in versions.json are ever started, or Loge's own image (the player,
 * src/own-image.ts), which is the release itself.
 */
export function need(key: string): string {
  const v = versions.images[key];
  if (!v) throw new Error(`versions.json has no image for ${key}`);
  return v;
}

/** Hash of everything that, when changed, requires recreating the container. */
export function specHash(svc: Service): string {
  const s = svc.spec;
  const canonical = JSON.stringify({
    image: s.image,
    env: Object.entries(s.env ?? {}).sort(),
    mounts: s.mounts ?? [],
    user: s.user ?? null,
    init: s.init ?? false,
    port: svc.port ?? null,
    hostPort: svc.hostPort ?? null,
    cmd: s.cmd ?? null,
    // B1 fields only when set, so B0 containers keep their hash.
    ...(s.entrypoint ? { entrypoint: s.entrypoint } : {}),
    ...(s.devices?.length ? { devices: s.devices } : {}),
    ...(s.gpus ? { gpus: s.gpus } : {}),
    ...(svc.ports ? { ports: svc.ports } : {}),
    // B2.3 fields only when set, so every existing container keeps its hash.
    ...(s.readOnly ? { readOnly: true } : {}),
    ...(s.capDrop?.length ? { capDrop: s.capDrop } : {}),
    ...(s.tmpfs && Object.keys(s.tmpfs).length ? { tmpfs: Object.entries(s.tmpfs).sort() } : {}),
    ...(s.healthcheck ? { healthcheck: s.healthcheck } : {}),
    ...(s.noNewPrivileges ? { noNewPrivileges: true } : {}),
    ...(svc.hostNetwork ? { hostNetwork: true } : {}),
    // 2027-01: only when set, so only the containers that get one are made anew
    ...(s.hostname ? { hostname: s.hostname } : {}),
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function containerSpec(svc: Service, hash: string): ContainerSpec {
  if (svc.hostNetwork && (svc.id !== ON_HOST_NETWORK || svc.spec.mounts?.length || svc.hostPort || svc.ports))
    throw new Error(`${svc.id} must not run on the host's network`);
  return {
    ...svc.spec,
    name: `loge-${svc.id}`,
    network: svc.hostNetwork ? "host" : NETWORK,
    aliases: svc.hostNetwork ? [] : [svc.id],
    ports: { ...(svc.hostPort && svc.port ? { [svc.hostPort]: `${svc.port}/tcp` } : {}), ...svc.ports },
    labels: {
      "loge.managed": "true",
      "loge.plugin": svc.plugin,
      "loge.service": svc.id,
      "loge.spec-hash": hash,
      "loge.version": versions.loge,
    },
  };
}

export function volumesOf(svc: Service): string[] {
  return (svc.spec.mounts ?? []).map((m) => m.split(":")[0] ?? "").filter((v) => v.startsWith("loge-"));
}
