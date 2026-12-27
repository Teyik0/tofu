import { mkdir } from "node:fs/promises";
import { join } from "node:path";

function run(...command: string[]) {
  const result = Bun.spawnSync(command, { stderr: "pipe", stdout: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed: ${result.stderr.toString()}`);
  }
}

export const smallVolumeSupported =
  process.platform === "darwin" ||
  (process.platform === "linux" &&
    Bun.which("sudo") !== null &&
    Bun.which("mkfs.ext4") !== null &&
    Bun.spawnSync(["sudo", "-n", "true"]).exitCode === 0);

export async function smallVolume(directory: string) {
  const image = join(directory, "drive.dmg");
  const path = join(directory, "drive");
  let connected = false;
  await mkdir(path);
  const macOS = process.platform === "darwin";
  if (macOS) {
    run("hdiutil", "create", "-size", "16m", "-fs", "HFS+", "-volname", "TofuDrive", image);
  } else {
    run("truncate", "-s", "16M", image);
    run("mkfs.ext4", "-q", "-m", "0", image);
  }
  function connect() {
    if (macOS) {
      run("hdiutil", "attach", "-nobrowse", "-mountpoint", path, image);
    } else {
      run("sudo", "-n", "mount", "-o", "loop", image, path);
      run("sudo", "-n", "chown", String(process.getuid?.() ?? 0), path);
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
    [Symbol.dispose]() {
      if (connected) {
        disconnect();
      }
    },
  };
}
