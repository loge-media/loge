// GPU detection for Jellyfin transcoding. sysfs and /proc/driver are the host's even inside the controller container.
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, join } from "node:path";
import type { Docker } from "./docker.ts";

export interface Gpu {
  node: string;
  vendor: "intel" | "amd" | "nvidia" | "other";
  driver: string;
}

export interface Hardware {
  gpus: Gpu[];
  nvidia: { driver?: string; toolkit: boolean };
  /** transcode options that work on this host, best first */
  options: ("vaapi" | "qsv" | "nvenc")[];
  notes: string[];
}

const VENDORS: Record<string, Gpu["vendor"]> = { "0x8086": "intel", "0x1002": "amd", "0x10de": "nvidia" };

export function scanDrm(root = "/sys/class/drm"): Gpu[] {
  let entries: string[];
  try {
    entries = readdirSync(root).filter((e) => /^renderD\d+$/.test(e));
  } catch {
    return [];
  }
  return entries.sort().map((node) => {
    const dev = join(root, node, "device");
    const vendor = VENDORS[read(join(dev, "vendor")) ?? ""] ?? "other";
    let driver = "";
    try {
      driver = basename(readlinkSync(join(dev, "driver")));
    } catch {}
    return { node: `/dev/dri/${node}`, vendor, driver };
  });
}

function read(p: string): string | undefined {
  try {
    return readFileSync(p, "utf8").trim();
  } catch {
    return undefined;
  }
}

export async function detect(
  docker: Docker,
  sys = "/sys/class/drm",
  proc = "/proc/driver/nvidia/version",
): Promise<Hardware> {
  const gpus = scanDrm(sys);
  const nvVersion = existsSync(proc) ? (read(proc)?.match(/Kernel Module\s+([\d.]+)/)?.[1] ?? "loaded") : undefined;
  const info = await docker.info();
  const toolkit =
    !!info.Runtimes?.nvidia ||
    !!info.DiscoveredDevices?.some((d) => d.Source === "cdi" && d.ID.startsWith("nvidia.com/gpu"));
  return { gpus, nvidia: { driver: nvVersion, toolkit }, ...choices(gpus, { driver: nvVersion, toolkit }) };
}

export function choices(gpus: Gpu[], nvidia: Hardware["nvidia"]): Pick<Hardware, "options" | "notes"> {
  const options: Hardware["options"] = [];
  const notes: string[] = [];
  const nv = gpus.some((g) => g.vendor === "nvidia") || !!nvidia.driver;
  if (nv) {
    if (!nvidia.driver) notes.push("NVIDIA card found, but no NVIDIA driver is loaded on the host.");
    else if (!nvidia.toolkit)
      notes.push(
        "NVIDIA driver found, but Docker has no NVIDIA runtime. Install the NVIDIA Container Toolkit on the host (this cannot be done from the browser), then press Detect again. Until then Jellyfin converts on the CPU.",
      );
    else options.push("nvenc");
  }
  if (gpus.some((g) => g.vendor === "intel")) options.push("qsv", "vaapi");
  else if (gpus.some((g) => g.vendor === "amd")) options.push("vaapi");
  if (!gpus.length && !nv) notes.push("No GPU visible: Jellyfin transcodes on the CPU.");
  return { options, notes };
}
