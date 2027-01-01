// `loge compose`: the containers Loge runs, as a Compose file to read, compare or keep. Read-only: it plans the same
// services as Apply and writes them down. Secrets are named, never printed.
import { Document, isMap } from "yaml";
import { containerSpec, NETWORK, specHash, versions, volumesOf } from "./catalog.ts";
import type { Config } from "./config.ts";
import { Secrets } from "./ctx.ts";
import { type ContainerSpec, Docker, LOG_CONFIG } from "./docker.ts";
import { wantedServices } from "./engine.ts";
import { sessionGated } from "./front.ts";
import { ownImageMissing, ownImageName } from "./own-image.ts";
import { Store } from "./secrets.ts";

/** A read-only store that notes which secrets the plan contains. */
class NotingStore extends Store {
  /** value → file name in the secrets folder */
  readonly used = new Map<string, string>();
  constructor(dataDir: string) {
    super(dataDir, { readOnly: true });
  }
  override secret(name: string, make?: () => string): string {
    const v = super.secret(name, make);
    this.used.set(v, name);
    return v;
  }
}

const variable = (file: string) => `LOGE_SECRET_${file.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase()}`;

/** One container in Compose's words; the same settings as `Docker.create()` sends. `text` prepares every free text. */
function composeService(s: ContainerSpec, text: (v: string) => string) {
  const list = (v?: string[]) => (v?.length ? v.map(text) : undefined);
  const h = s.healthcheck;
  return {
    image: s.image,
    container_name: s.name,
    hostname: s.hostname,
    restart: s.restart ?? "unless-stopped",
    user: s.user,
    init: s.init || undefined,
    entrypoint: list(s.entrypoint),
    command: list(s.cmd),
    environment: s.env && Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, text(v)])),
    ports: list(Object.entries(s.ports ?? {}).map(([host, port]) => `${host}:${port}`)),
    volumes: list(s.mounts),
    tmpfs: list(Object.entries(s.tmpfs ?? {}).map(([path, opts]) => `${path}:${opts}`)),
    devices: list(s.devices?.map((d) => `${d}:${d}:rwm`)),
    ...(s.gpus && {
      deploy: { resources: { reservations: { devices: [{ driver: s.gpus, count: "all", capabilities: ["gpu"] }] } } },
    }),
    read_only: s.readOnly,
    cap_drop: list(s.capDrop),
    security_opt: s.noNewPrivileges ? ["no-new-privileges"] : undefined,
    healthcheck:
      h &&
      (h.test[0] === "NONE"
        ? { disable: true }
        : {
            test: list(h.test),
            interval: `${h.intervalSeconds}s`,
            timeout: `${h.timeoutSeconds}s`,
            retries: h.retries,
          }),
    logging: { driver: LOG_CONFIG.Type, options: LOG_CONFIG.Config },
    // Compose gives a service its own name on the network, which is the one the others know
    ...(s.network === "host" ? { network_mode: "host" } : { networks: [s.network] }),
  };
}

export async function composeFile(dataDir: string, config: Config, docker = new Docker()): Promise<string> {
  const store = new NotingStore(dataDir);
  const wanted = await wantedServices(docker, config, new Secrets(store, config));

  const named = new Set<string>();
  /** `$` is Compose's own sign, so a literal one is doubled; then every secret becomes a variable that must be set. */
  const text = (v: string) => {
    let out = v.replaceAll("$", "$$$$");
    for (const [value, file] of store.used) {
      const parts = out.split(value.replaceAll("$", "$$$$"));
      if (parts.length < 2) continue;
      named.add(file);
      out = parts.join(`\${${variable(file)}:?its value is in /data/secrets/${file}}`);
    }
    return out;
  };

  const services = Object.fromEntries(
    // without Loge's labels: a container made from this file is not Loge's to change
    wanted.map((svc) => [svc.id, composeService(containerSpec(svc, specHash(svc)), text)]),
  );
  const volumes = [...new Set(wanted.flatMap(volumesOf))];
  const doc = new Document(
    {
      name: "loge",
      services,
      networks: { [NETWORK]: { external: true } },
      ...(volumes.length ? { volumes: Object.fromEntries(volumes.map((v) => [v, { external: true }])) } : {}),
    },
    { aliasDuplicateObjects: false },
  );
  for (const svc of wanted) {
    const own = ownImageName(svc.spec.image);
    const node = doc.getIn(["services", svc.id]);
    if (own && isMap(node)) node.commentBefore = ` the image of ${own} on this host`;
  }

  const gated = wanted.filter((s) => sessionGated(config, s.id)).map((s) => s.id);
  const adopted = Object.entries(config.adopt).map(([id, a]) => `${a?.container} (${id})`);
  const noImage = config.plugins.includes("player") ? ownImageMissing() : undefined;
  const lines = [
    `The containers Loge ${versions.loge} runs for loge.yaml, written by \`loge compose\`.`,
    "",
    "Loge does not use this file. Do not run it next to Loge: two managers would change the same containers.",
    "To go on without Loge: stop and remove Loge's container and the ones below (not their volumes), then",
    "`docker compose up -d`. The network and the volumes are the existing ones, with all settings and data in them.",
    ...(gated.length
      ? [
          `Caddy asks Loge who is signed in before it opens ${gated.join(", ")}. Without Loge they do not open:`,
          "take their ports from caddy and publish them on the services themselves.",
        ]
      : []),
    "",
    "Not in it:",
    "- Loge's own container, which you started yourself",
    ...(adopted.length ? [`- your own containers that Loge only uses: ${adopted.join(", ")}`] : []),
    ...(config.storage.nas ? ["- the address and login of the NAS: they are in the loge-nas-… volumes"] : []),
    ...(noImage ? [`- the player: ${noImage}`] : []),
    ...(named.size
      ? [
          "- secrets. Put them into a file named .env next to this one; each value is the content of the file named here,",
          "  in Loge's data volume:",
          ...[...named].sort().map((f) => {
            const missing = store.missing.has(f) ? " (not there yet: Apply creates it)" : "";
            return `    ${variable(f)}  from /data/secrets/${f}${missing}`;
          }),
        ]
      : []),
  ];
  doc.commentBefore = lines.map((l) => (l ? ` ${l}` : "")).join("\n");
  return doc.toString({ lineWidth: 0 });
}
