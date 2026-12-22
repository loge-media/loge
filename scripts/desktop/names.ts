// The names of Loge Desktop's packages: as scripts/desktop/build.ts writes them, and as a release publishes them
// (scripts/release). One place, so that a renamed package cannot drop out of a release unnoticed.

export type Target = "linux-x64" | "macos-arm64" | "windows-x64";
export const TARGETS: readonly Target[] = ["linux-x64", "macos-arm64", "windows-x64"];

/** The package's own revision on top of Loge's version: what the .deb, the app and the installer call themselves. */
export const packageVersion = (loge: string) => `${loge}+desktop1`;

/** What the build writes. The "+" is fine in a file name, but not in every download link. */
export function buildName(target: Target, loge: string): string {
  const v = packageVersion(loge);
  if (target === "linux-x64") return `loge-desktop_${v}_amd64.deb`;
  if (target === "macos-arm64") return `Loge_${v}_arm64.dmg`;
  return `Loge-Setup-${v}-x64.exe`;
}

/** What a release publishes: Loge's version and the platform, characters that need no escaping in a URL. */
export function releaseName(target: Target, loge: string): string {
  if (target === "linux-x64") return `loge-desktop_${loge}_linux-x64.deb`;
  if (target === "macos-arm64") return `Loge-${loge}-macos-arm64.dmg`;
  return `Loge-Setup-${loge}-windows-x64.exe`;
}

export const sourceName = (loge: string) => `loge-${loge}-source.tar.gz`;
