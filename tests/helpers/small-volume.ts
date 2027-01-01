import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function run(...command: string[]) {
  const result = Bun.spawnSync(command, { stderr: "pipe", stdout: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString();
}

const attachedDisk = /^\/dev\/disk\d+/mu;
const detachAttempts = 40;

async function detach(disk: string) {
  const command = ["hdiutil", "detach", disk, "-force"];
  for (let attempt = 1; ; attempt += 1) {
    const { exitCode, stderr } = Bun.spawnSync(command, { stderr: "pipe", stdout: "pipe" });
    if (exitCode === 0) {
      return;
    }
    const reason = stderr.toString();
    if (attempt === detachAttempts || !reason.includes("Resource busy")) {
      const holders = Bun.spawnSync(["lsof", disk, `${disk}s1`]).stdout.toString();
      throw new Error(
        `${command.join(" ")} failed after ${attempt} attempts: ${reason}Held by: ${holders || "no listed process"}`,
      );
    }
    // biome-ignore lint/performance/noAwaitInLoops: macOS can keep an unmounted disk busy for seconds.
    await Bun.sleep(250);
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

export const fatFileSystems: ("exFAT" | "FAT")[] =
  smallVolumeSupported && hardLinklessVolumeSupported
    ? [
        "FAT",
        ...(process.platform === "darwin" || Bun.which("mkfs.exfat") ? (["exFAT"] as const) : []),
      ]
    : [];

export async function smallVolume(
  {
    fileSystem = process.platform === "darwin" ? "exFAT" : "FAT",
    hardLinks,
  }: { fileSystem?: "exFAT" | "FAT"; hardLinks: boolean } = { hardLinks: true },
) {
  const unlinked = fileSystem === "FAT" ? "MS-DOS" : "ExFAT";
  const directory = await mkdtemp(join(tmpdir(), "tofu-drive-"));
  const image = join(directory, "drive.dmg");
  const path = join(directory, "drive");
  let connected = false;
  let disk = "";
  await mkdir(path);
  const macOS = process.platform === "darwin";
  if (macOS) {
    run(
      "hdiutil",
      "create",
      "-size",
      "16m",
      "-fs",
      hardLinks ? "HFS+" : unlinked,
      "-volname",
      "TofuDrive",
      image,
    );
  } else {
    run("truncate", "-s", "16M", image);
    if (hardLinks) {
      run("mkfs.ext4", "-q", "-m", "0", "-O", "^has_journal", image);
    } else {
      run(fileSystem === "FAT" ? "mkfs.vfat" : "mkfs.exfat", image);
    }
  }
  function connect() {
    if (macOS) {
      const attached = run("hdiutil", "attach", "-nobrowse", "-mountpoint", path, image);
      disk = attached.match(attachedDisk)?.[0] ?? path;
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
  async function disconnect() {
    if (macOS) {
      await detach(disk);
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
        await disconnect();
      }
      await rm(directory, { force: true, recursive: true });
    },
  };
}
