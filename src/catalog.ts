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
  /**
   * The service whose network this one lives in (qBittorrent behind the VPN): it has no network of its own, so without
   * that service it has no connection at all. Its ports and its name on the loge network are published there (`carries`).
   */
  via?: string;
  /** the services that live in this one's network, with the host ports they publish */
  carries?: { id: string; ports: Record<string, string> }[];
  spec: Omit<ContainerSpec, "labels" | "network" | "aliases" | "name">;
}

/** The container id of the service a container shares the network of, and (on that one) the services it carries. */
export const VIA_LABEL = "loge.via";
export const CARRIES_LABEL = "loge.carries";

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
    ...(s.capAdd?.length ? { capAdd: s.capAdd } : {}),
    ...(svc.via ? { via: svc.via } : {}),
    ...(svc.carries ? { carries: svc.carries } : {}),
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/** `viaId`: the running container of `svc.via`. */
export function containerSpec(svc: Service, hash: string, viaId?: string): ContainerSpec {
  if (svc.via && !viaId) throw new Error(`${svc.id} needs the network of ${svc.via}, which is not there`);
  return {
    ...svc.spec,
    name: `loge-${svc.id}`,
    network: viaId ? `container:${viaId}` : NETWORK,
    aliases: viaId ? [] : [svc.id, ...(svc.carries ?? []).map((c) => c.id)],
    ports: viaId
      ? {}
      : {
          ...(svc.hostPort && svc.port ? { [svc.hostPort]: `${svc.port}/tcp` } : {}),
          ...svc.ports,
          ...Object.assign({}, ...(svc.carries ?? []).map((c) => c.ports)),
        },
    labels: {
      ...(viaId ? { [VIA_LABEL]: viaId } : {}),
      ...(svc.carries?.length ? { [CARRIES_LABEL]: svc.carries.map((c) => c.id).join(",") } : {}),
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
