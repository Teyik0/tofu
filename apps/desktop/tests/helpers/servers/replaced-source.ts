import { renameSync, writeFileSync } from "node:fs";

const { file } = Bun;
Object.assign(Bun, {
  file: (...args: Parameters<typeof file>) => {
    const opened = file(...args);
    const path = String(args[0]);
    if (path.endsWith("Replaced.torrent")) {
      const read = opened.bytes.bind(opened);
      opened.bytes = async () => {
        const bytes = await read();
        writeFileSync(`${path}.new`, "Another file of the user");
        renameSync(`${path}.new`, path);
        return bytes;
      };
    }
    return opened;
  },
});
