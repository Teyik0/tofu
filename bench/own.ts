import { mkdirSync, mkdtempSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as after from "../src/api/modules/torrents/helpers/storage-paths";
import * as before from "../src/api/modules/torrents/helpers/storage-paths-old";
import * as fast from "../src/api/modules/torrents/helpers/storage-paths-fast";
import * as pre from "../src/api/modules/torrents/helpers/storage-paths-pre";

const count = 5000;
const median = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1] ?? 0;
function timed(times: number, run: (i: number) => unknown) {
  return median(Array.from({ length: times }, (_, i) => { const t = performance.now(); run(i); return performance.now() - t; }));
}
function library(shared: boolean, root: string) {
  const entries = new Map<string, any>();
  for (let i = 0; i < count; i += 1) {
    const id = i.toString(16).padStart(40, "0");
    const savePath = shared ? root : join(root, `d${i}`);
    mkdirSync(join(savePath, `T${i}`), { recursive: true });
    const s = statSync(savePath);
    entries.set(id, {
      detail: { id, savePath, pieces: 10, files: [1, 2, 3].map((f, index) => ({ index, path: `T${i}/Episode ${f}.mkv`, name: `Episode ${f}.mkv`, priority: "normal", progress: 1, downloaded: 9, length: 9 })) },
      filePaths: {}, storageClaimed: true, storageFiles: [], storageRoot: { dev: s.dev, ino: s.ino, canonicalPath: savePath },
    });
  }
  return entries;
}
for (const shared of [true, false]) {
  for (const [name, mod] of [["next", pre], ["+97", before], ["+97 fast", fast], ["index", after], ["next", pre], ["+97", before], ["+97 fast", fast], ["index", after]] as const) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "own-")));
    const entries = library(shared, root);
    const list = [...entries.values()];
    const paths: any = mod.storagePaths({ state: { entries } } as any);
    const file = (e: any) => join(e.detail.savePath, e.detail.files[0].path);
    const decide = (i: number) => {
      const e = list[(i * 37) % count];
      const r = paths.storageReservations(new Set([e]));
      for (const f of e.detail.files) r.has((r.key ?? paths.storageKey)(e.detail.savePath, f.path));
      return r;
    };
    const row: Record<string, number> = {};
    row.firstDecision = timed(1, decide);
    row.decision = timed(15, decide);
    row.removalDecision = timed(15, (i) => mod.sameFileKeys(decide(i))(file(list[i])));
    row.firstCheck = timed(1, () => paths.claimed(file(list[0])));
    row.check = timed(200, (i) => paths.claimed(file(list[i])));
    row.checkFree = timed(200, (i) => paths.claimed(join(root, `free${i}`)));
    row.checkAfterRemoval = timed(15, (i) => { entries.delete(list[count - 1 - i].detail.id); return paths.claimed(file(list[i])); });
    row.freeAfterRemoval = timed(15, (i) => { entries.delete(list[count - 100 - i].detail.id); return paths.claimed(join(root, `free${i}`)); });
    console.log(`REUSE ${shared ? "one folder " : "own folders"} ${name.padEnd(8)} ${Object.entries(row).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(" | ")}`);
  }
}
