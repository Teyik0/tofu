import { test } from "bun:test";
import { existsSync, linkSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { versionedPeer } from "../helpers/hybrid-peer";

for (const version of ["v1", "hybrid"] as const) {
  for (const beside of ["nothing", "same size", "longer", "second hard link"] as const) {
    for (const when of ["before the first start", "before a restart"] as const) {
      test(`${version} ${beside} ${when}`, async () => {
        await using source = await versionedPeer(version, { "a.bin": 40_000, "b.bin": 10_000, "c.bin": 20_000 });
        const { id } = source;
        await using app = await application();
        let server = await app.start();
        const target = join(app.downloadPath, "Shared", "b.bin");
        const place = () => {
          if (beside === "nothing") return;
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, new Uint8Array(beside === "longer" ? 50_000 : 10_000).fill(9));
          if (beside === "second hard link") linkSync(target, join(app.directory, "elsewhere.bin"));
        };
        const torrent = () => server.client.torrents({ id });
        const until = async () => {
          const end = Date.now() + 12_000;
          while (Date.now() < end) {
            const current = success(await torrent().get());
            if (current.status === "seeding" || current.error) return current;
            await Bun.sleep(100);
          }
          return success(await torrent().get());
        };
        const show = async (step: string) => {
          const { error, files, status, storageIssue } = await until();
          const size = existsSync(target) ? lstatSync(target).size : "absent";
          console.log(`PROBE ${process.env.PROBE_CODE} ${version} | b.bin ${beside}, ${when} | ${step} | ${status} ${files.map(({ progress }) => progress).join("/")} | ${storageIssue?.kind ?? "no issue"} | ${error ?? "no error"} | b.bin ${size}`);
        };
        success(await server.client.torrents.file.post({ file: source.file, paused: "true" }));
        success(await torrent().files({ index: "1" }).put({ priority: "skip" }));
        if (when === "before the first start") place();
        const resumed = await torrent().resume.post();
        console.log(`PROBE ${process.env.PROBE_CODE} ${version} | b.bin ${beside}, ${when} | resume answered ${resumed.status}`);
        await torrent().peers.post({ peer: source.address });
        await show("first start");
        if (when === "before a restart") {
          await server.stop();
          place();
          server = await app.start();
          await show("restarted");
        }
      }, 90_000);
    }
  }
}
