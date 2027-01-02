// usage: extract.mjs <archive.tar.zst> <folder>
import { mkdirSync } from "node:fs";
const [archive, folder] = process.argv.slice(2);
mkdirSync(folder, { recursive: true });
const tar = `${folder}/package.tar`;
await Bun.write(tar, Bun.zstdDecompressSync(await Bun.file(archive).bytes()));
const { exitCode, stderr } = Bun.spawnSync(["tar", "-xf", "package.tar"], { cwd: folder });
if (exitCode !== 0) throw new Error(stderr.toString());
await Bun.file(tar).delete();
