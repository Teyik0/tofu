export const releaseTargets: DesktopTarget[] = [
  { arch: "arm64", platform: "macos" },
  { arch: "x64", platform: "win" },
  { arch: "x64", platform: "linux" },
  { arch: "arm64", platform: "linux" },
];

export function desktopTarget(platform: string, arch: string): DesktopTarget | null {
  let name = platform;
  if (platform === "darwin") {
    name = "macos";
  } else if (platform === "win32") {
    name = "win";
  }
  return releaseTargets.find((target) => target.platform === name && target.arch === arch) ?? null;
}

export function installerName(version: string, target: DesktopTarget) {
  return `Tofu-${version}-${target.platform}-${target.arch}.${installerExtension(target)}`;
}

export function installerExtension(target: DesktopTarget) {
  return ({ linux: "tar.gz", macos: "dmg", win: "zip" } as const)[target.platform];
}

export function hostDesktopTarget() {
  const target = desktopTarget(process.platform, process.arch);
  if (!target) {
    throw new Error(`Unsupported desktop target: ${process.platform}/${process.arch}`);
  }
  return target;
}

export interface DesktopTarget {
  arch: "arm64" | "x64";
  platform: "macos" | "win" | "linux";
}
