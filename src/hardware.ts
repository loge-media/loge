// GPU detection for Jellyfin transcoding. sysfs and /proc/driver are the host's even inside the controller container.
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, join } from "node:path";
import type { Docker } from "./docker.ts";

export interface Gpu {
  node: string;
  vendor: "intel" | "amd" | "nvidia" | "other";
  driver: string;
  /** the PCI device id ("0x4692"), so a swapped card is seen as another one */
  id?: string;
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
    const id = read(join(dev, "device"));
    return { node: `/dev/dri/${node}`, vendor, driver, ...(id ? { id } : {}) };
  });
}

/** The card Jellyfin uses for a choice, in the order of `choices()`; undefined when none of that kind is seen. */
export function cardFor(gpus: Gpu[], transcode: "vaapi" | "qsv"): Gpu | undefined {
  const first = (vendor: Gpu["vendor"]) => gpus.find((g) => g.vendor === vendor);
  return first("intel") ?? (transcode === "vaapi" ? first("amd") : undefined);
}

/** Its render node; the usual first one when the card is not seen. */
export const renderNode = (gpus: Gpu[], transcode: "vaapi" | "qsv"): string =>
  cardFor(gpus, transcode)?.node ?? "/dev/dri/renderD128";

/** Jellyfin's names for the codecs, in the order it lists them, and the VAAPI profiles that belong to each. */
const PROFILES: [codec: string, profile: RegExp][] = [
  ["h264", /^H264/],
  ["hevc", /^HEVC/],
  ["mpeg2video", /^MPEG2/],
  ["vc1", /^VC1/],
  ["vp8", /^VP8/],
  ["vp9", /^VP9/],
  ["av1", /^AV1/],
];

export interface Decoders {
  codecs: string[];
  hevc10: boolean;
  vp9_10: boolean;
}

/** What a card decodes, from the output of `vainfo`: only the VLD entry points are decoders. */
export function decodersFrom(vainfo: string): Decoders {
  const found = [...vainfo.matchAll(/^\s*VAProfile(\w+)\s*:\s*VAEntrypointVLD\s*$/gm)].map((m) => m[1] as string);
  return {
    codecs: PROFILES.filter(([, profile]) => found.some((f) => profile.test(f))).map(([codec]) => codec),
    hevc10: found.includes("HEVCMain10"),
    vp9_10: found.includes("VP9Profile2"),
  };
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
