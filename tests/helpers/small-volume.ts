import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function run(...command: string[]) {
  const result = Bun.spawnSync(command, { stderr: "pipe", stdout: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed: ${result.stderr.toString()}`);
  }
}

export const hardLinklessVolumeSupported =
  process.platform === "darwin" ||
  (process.platform === "linux" && Bun.which("mkfs.vfat") !== null);

export const smallVolumeSupported =
  process.platform === "darwin" ||
  (process.platform === "linux" &&
    Bun.which("sudo") !== null &&
    Bun.which("mkfs.ext4") !== null &&
    Bun.spawnSync(["sudo", "-n", "true"]).exitCode === 0);

export async function smallVolume({ hardLinks } = { hardLinks: true }) {
  const directory = await mkdtemp(join(tmpdir(), "tofu-drive-"));
  const image = join(directory, "drive.dmg");
  const path = join(directory, "drive");
  let connected = false;
  await mkdir(path);
  const macOS = process.platform === "darwin";
  if (macOS) {
    run(
      "hdiutil",
      "create",
      "-size",
      "16m",
      "-fs",
      hardLinks ? "HFS+" : "ExFAT",
      "-volname",
      "TofuDrive",
      image,
    );
  } else {
    run("truncate", "-s", "16M", image);
    if (hardLinks) {
      run("mkfs.ext4", "-q", "-m", "0", "-O", "^has_journal", image);
    } else {
      run("mkfs.vfat", image);
    }
  }
  function connect() {
    if (macOS) {
      run("hdiutil", "attach", "-nobrowse", "-mountpoint", path, image);
    } else {
      const owner = String(process.getuid?.() ?? 0);
      if (hardLinks) {
        run("sudo", "-n", "mount", "-o", "loop", image, path);
        run("sudo", "-n", "chown", owner, path);
      } else {
        run("sudo", "-n", "mount", "-o", `loop,uid=${owner}`, image, path);
      }
    }
    connected = true;
  }
  function disconnect() {
    if (macOS) {
      run("hdiutil", "detach", path, "-force");
    } else {
      run("sudo", "-n", "umount", path);
    }
    connected = false;
  }
  connect();
  return {
    connect,
    disconnect,
    path,
    async [Symbol.asyncDispose]() {
      if (connected) {
        disconnect();
      }
      await rm(directory, { force: true, recursive: true });
    },
  };
}
