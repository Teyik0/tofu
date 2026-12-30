import { open } from "node:fs/promises";
import { join } from "node:path";
import { smallVolume } from "../tests/helpers/small-volume";
const rounds = 100;
for (const flush of [false, true]) {
  process.env.VARIANT = flush ? "plain-flush" : "plain";
  for (let round = 0; round < rounds; round += 1) {
    const drive = await smallVolume();
    const path = join(drive.path, "Movie.mkv");
    await Bun.write(path, new Uint8Array(4 * 1024 * 1024));
    if (flush) {
      const file = await open(path, "r");
      await file.sync();
      await file.close();
    }
    await drive[Symbol.asyncDispose]();
  }
  console.log(`REUSE ${process.env.VARIANT} ${rounds} rounds done`);
}
