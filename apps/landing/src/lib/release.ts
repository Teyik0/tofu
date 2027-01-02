const installers = {
  linuxArm64: "linux-arm64.tar.gz",
  linuxX64: "linux-x64.tar.gz",
  macos: "macos-arm64.dmg",
  windows: "win-x64.zip",
} as const;

export async function latestRelease() {
  const response = await fetch("https://api.github.com/repos/Teyik0/tofu/releases/latest", {
    headers: process.env.GITHUB_TOKEN
      ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` }
      : {},
  });
  if (!response.ok) {
    throw new Error(`GitHub answered ${response.status} for the latest release`);
  }
  const release: GitHubRelease = await response.json();
  const installer = (suffix: string) => {
    const asset = release.assets.find(({ name }) => name.endsWith(suffix));
    if (!asset) {
      throw new Error(`${release.tag_name} has no ${suffix} installer`);
    }
    return { size: `${Math.round(asset.size / 1024 ** 2)} MB`, url: asset.browser_download_url };
  };
  return {
    linuxArm64: installer(installers.linuxArm64),
    linuxX64: installer(installers.linuxX64),
    macos: installer(installers.macos),
    version: release.tag_name.replace("v", ""),
    windows: installer(installers.windows),
  };
}

export type Release = Awaited<ReturnType<typeof latestRelease>>;

interface GitHubRelease {
  assets: { browser_download_url: string; name: string; size: number }[];
  tag_name: string;
}
