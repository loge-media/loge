// Recyclarr: TRaSH Guides quality profiles for the chosen quality preset, synced once now and daily by its own cron.

import { createHash } from "node:crypto";
import type { Config } from "../config.ts";
import { type Ctx, done, type Outcome, ok } from "../ctx.ts";
import { tar } from "../docker.ts";
import { arrApps } from "../plugins/meta.ts";
import { profiles } from "./arr.ts";

interface AppPreset {
  profile: string;
  name: string;
  groups: string[];
  /** instead of the guide's own list, best first; upgrades stop at the first */
  qualities?: string[];
}

interface Preset {
  radarr: AppPreset;
  sonarr: AppPreset;
}

// trash_ids from `recyclarr list quality-profiles|custom-format-groups <app>` (guide as of recyclarr 8.7).
const HD: Preset = {
  radarr: {
    profile: "d1d67249d3890e49bc12e275d989a7e9",
    name: "HD Bluray + WEB",
    groups: ["f8bf8eab4617f12dfdbd16303d8da245", "a3ac6af01d78e4f21fcb75f601ac96df"], // Golden Rule HD, Unwanted
  },
  sonarr: {
    profile: "72dae194fc92bf828f32cde7744e51a1",
    name: "WEB-1080p",
    groups: ["158188097a58d7687dee647e04af0da3", "59c3af66780d08332fdc64e68297098f"], // Golden Rule HD, Unwanted
  },
};

const UHD: Preset = {
  radarr: {
    profile: "64fb5f9858489bdac2af690e27c8f42f",
    name: "UHD Bluray + WEB",
    groups: ["ff204bbcecdd487d1cefcefdbf0c278d", "a3ac6af01d78e4f21fcb75f601ac96df"], // Golden Rule UHD, Unwanted
    // The guide's profile takes 2160p only, so a title without a 4K release would never arrive. "4K preferred" takes
    // 1080p then, and replaces it once there is 4K.
    qualities: ["Bluray-2160p", "WEB 2160p", "Bluray-1080p", "WEB 1080p"],
  },
  sonarr: {
    profile: "d1498e7d189fbe6c7110ceaabb7473e6",
    name: "WEB-2160p",
    groups: ["e3f37512790f00d0e89e54fe5e790d1c", "59c3af66780d08332fdc64e68297098f"], // Golden Rule UHD, Unwanted
    qualities: ["WEB 2160p", "WEB 1080p"],
  },
};

/** "compatible" uses the HD profiles too: the Golden Rule HD group already rejects x265 at 1080p, so H.264 wins. */
export const qualityPreset = (q: Config["presets"]["quality"]): Preset => (q === "4k" ? UHD : HD);

/** A quality list in Recyclarr's syntax; "WEB 1080p" is the guide's group of downloads and rips. */
function qualityLines(list: string[]): string[] {
  const entry = (q: string) => {
    const web = /^WEB (\d+p)$/.exec(q)?.[1];
    return [
      `          - name: ${q}`,
      ...(web ? ["            qualities:", `              - WEBDL-${web}`, `              - WEBRip-${web}`] : []),
    ];
  };
  return [
    "        upgrade:",
    "          allowed: true",
    `          until_quality: ${list[0]}`,
    "          until_score: 10000",
    "        qualities:",
    ...list.flatMap(entry),
  ];
}

export function recyclarrYaml(c: Config): string {
  const p = qualityPreset(c.presets.quality);
  const block = (app: "radarr" | "sonarr", port: number, type: string) => {
    const x = p[app];
    return [
      `${app}:`,
      `  ${app}:`,
      `    base_url: http://${app}:${port}`,
      `    api_key: !env_var ${app.toUpperCase()}_API_KEY`,
      "    quality_definition:",
      `      type: ${type}`,
      "    quality_profiles:",
      `      - trash_id: ${x.profile}  # ${x.name}`,
      "        reset_unmatched_scores:",
      "          enabled: true",
      ...(x.qualities ? qualityLines(x.qualities) : []),
      "    custom_format_groups:",
      "      add:",
      ...x.groups.map((g) => `        - trash_id: ${g}`),
    ].join("\n");
  };
  const apps = arrApps(c.content);
  const blocks = [
    ...(apps.includes("radarr") ? [block("radarr", 7878, "movie")] : []),
    ...(apps.includes("sonarr") ? [block("sonarr", 8989, "series")] : []),
  ];
  return `# Written by Loge (quality preset: ${c.presets.quality}). Changes here are overwritten on the next run.\n${blocks.join("\n\n")}\n`;
}

export async function sync(ctx: Ctx): Promise<Outcome> {
  const id = ctx.container("recyclarr");
  if (!id) throw new Error("recyclarr container unknown");
  const yaml = recyclarrYaml(ctx.config);
  const hash = createHash("sha256").update(yaml).digest("hex");
  const p = qualityPreset(ctx.config.presets.quality);
  const apps = arrApps(ctx.config.content);
  const names = apps.map((a) => p[a].name).join(" / ");
  const have = await Promise.all(apps.map(async (a) => (await profiles(ctx, a)).some((x) => x.name === p[a].name)));
  const present = have.every(Boolean);
  if (present && ctx.store.get<string>("recyclarr.hash") === hash) return ok(names);

  const { uid, gid } = ctx.config.storage;
  await ctx.docker.putArchive(id, "/config", tar([{ path: "recyclarr.yml", content: yaml, uid, gid }]));
  const res = await ctx.docker.exec(id, ["recyclarr", "sync"]);
  if (res.code !== 0) throw new Error(`recyclarr sync failed: ${res.output.trim().split("\n").slice(-3).join(" | ")}`);
  ctx.store.set("recyclarr.hash", hash);
  return done(`synced ${names}`);
}
