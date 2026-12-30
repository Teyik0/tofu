import { test } from "bun:test";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";

const names = (process.env.PROBE_FS ?? "").split(",");
const run = (...args: string[]) => {
  const { exitCode, stderr } = Bun.spawnSync(["bash", "mounts.sh", ...args]);
  if (exitCode !== 0) throw new Error(`${args.join(" ")}: ${stderr.toString()}`);
};
const dropCaches = () => Bun.spawnSync(["sudo", "sh", "-c", "sync; echo 3 > /proc/sys/vm/drop_caches"]);

for (const [position, fs] of names.entries()) {
  test(fs, async () => {
    run(fs, "make");
    run(fs, "mount");
    await using mounted = new AsyncDisposableStack();
    mounted.defer(() => { Bun.spawnSync(["bash", "mounts.sh", fs, "umount"]); });
    const size = 16 * 1024 * 1024;
    await using seed = await application();
    const season = await seededSeason(seed, { "Episode 1.mkv": Buffer.alloc(size, 130 + position * 2), "Episode 2.mkv": Buffer.alloc(size, 131 + position * 2) });
    const { id } = season;
    await using app = await application();
    const root = join("/mnt/probe", fs, "downloads");
    let server = await app.start();
    const show = async (step: string) => {
      const t = success(await server.client.torrents({ id }).get());
      const files = [root, ...["Episode 1.mkv", "Episode 2.mkv"].map((name) => join(root, "Season", name))].map((path) => {
        if (!existsSync(path)) return "-";
        const s = lstatSync(path);
        const raw = Bun.spawnSync(["stat", "-c", "%d %i %W %Z", path]).stdout.toString().trim();
        return `${s.dev}:${s.ino} birth ${s.birthtimeMs} change ${s.ctimeMs} stat(${raw})`;
      });
      console.log(`PROBE ${fs} | ${step} | ${t.status} ${t.progress.toFixed(3)} | ${t.storageIssue?.kind ?? "no issue"} | ${t.error ?? ""}`);
      console.log(`PROBE ${fs} | ${step} | ${files.join(" || ")}`);
      return t;
    };
    const answer = (step: string, result: { status: number; error: { value: unknown } | null }) =>
      console.log(`PROBE ${fs} | ${step} answered ${result.status} ${JSON.stringify(result.error?.value ?? "")}`);
    const remount = async () => { await server.stop(); run(fs, "umount"); dropCaches(); run(fs, "mount"); server = await app.start(); };
    const over = async (value: number, ms = 40_000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const t = success(await server.client.torrents({ id }).get());
        if (t.progress >= value || t.error) return;
        await Bun.sleep(250);
      }
      console.log(`PROBE ${fs} | did not reach ${value}`);
    };

    success(await server.client.destinations({ id: "default" }).put({ downloadPath: root, name: "Probe" }));
    success(await server.client.settings.patch({ downloadLimit: 512 * 1024 }));
    success(await server.client.torrents.file.post({ file: season.file, paused: "false" }));
    await season.connect(server.client);
    await over(0.05);
    await show("downloading");
    dropCaches();
    await Bun.sleep(12_000);
    await show("after a storage check without cache");
    answer("pause", await server.client.torrents({ id }).pause.post());
    dropCaches();
    answer("resume", await server.client.torrents({ id }).resume.post());
    await waitFor(() => season.connect(server.client).then(() => true, () => false), (done) => done, 5000).catch(() => undefined);
    await Bun.sleep(3000);
    await show("resumed");
    await remount();
    await Bun.sleep(6000);
    const again = await show("restarted after a remount while downloading");
    if (again.storageIssue || again.error) {
      answer("verify", await server.client.torrents({ id }).verify.post());
      answer("resume", await server.client.torrents({ id }).resume.post());
    }
    answer("pause", await server.client.torrents({ id }).pause.post());
    await remount();
    answer("resume after a remount while paused", await server.client.torrents({ id }).resume.post());
    await Bun.sleep(3000);
    await show("resumed after a remount while paused");
    success(await server.client.settings.patch({ downloadLimit: 0 }));
    await season.connect(server.client).catch(() => undefined);
    await over(1);
    await Bun.sleep(2000);
    await show("finished");
    await remount();
    await Bun.sleep(8000);
    await show("finished, restarted after a remount");
  }, 300_000);
}
