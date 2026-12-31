import { join } from "node:path";

import parseTorrent from "parse-torrent";

import type { application } from "./app";
import { success } from "./assert";
import { waitFor } from "./poll";

type Application = Awaited<ReturnType<typeof application>>;
type Client = Awaited<ReturnType<Application["start"]>>["client"];

export async function seededSeason(
  seed: Application,
  episodes: Record<string, Uint8Array>,
  pieceSize: "16384" | "1048576" = "16384",
) {
  const server = await seed.start();
  const { client } = server;
  const folder = join(seed.downloadPath, "Season");
  await Promise.all(
    Object.entries(episodes).map(([name, bytes]) => Bun.write(join(folder, name), bytes)),
  );
  const { torrent } = success(
    await client["torrent-creation"].post({
      comment: "",
      path: folder,
      pieceSize,
      private: false,
      startSeeding: true,
      trackers: [],
    }),
  );
  const { infoHash: id } = await parseTorrent(new Uint8Array(await torrent.arrayBuffer()));
  const { port } = success(await client.host.get()).session;
  return {
    async connect(other: Client) {
      success(await client.torrents({ id }).resume.post());
      const peer = `127.0.0.1:${port}`;
      success(
        await waitFor(
          async () => await other.torrents({ id }).peers.post({ peer }),
          ({ status }) => status !== 409,
        ),
      );
    },
    disconnect: async () => success(await client.torrents({ id }).pause.post()),
    file: torrent,
    id,
    server,
  };
}
