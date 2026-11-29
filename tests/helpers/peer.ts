import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import parseTorrent, { toMagnetURI } from "parse-torrent";

import type { NativeEvent, SessionSnapshot } from "../../native/libtorrent/binding";
import { libtorrent as nativeBinding } from "./libtorrent";
import { waitFor } from "./poll";

export async function peer(
  length?: number,
  filename?: string,
  options: { bindAddress?: string } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "tofu-peer-"));
  await using startup = new AsyncDisposableStack();
  startup.defer(() => rm(directory, { force: true, recursive: true }));
  const bytes = randomBytes(length ?? 65_536);
  const name = filename ?? "Example - 01.mkv";
  const source = join(directory, name);
  await Bun.write(source, bytes);
  const torrentFile = await nativeBinding.createTorrent(
    JSON.stringify({
      createdBy: "Tofu integration fixture",
      path: source,
      pieceLength: 16_384,
      private: false,
      trackers: [],
    }),
  );
  const parsed = await parseTorrent(torrentFile);
  const session = nativeBinding.open(
    JSON.stringify({
      bindAddress: options.bindAddress ?? "127.0.0.1",
      dht: false,
      lsd: false,
      natPmp: false,
      natUpnp: false,
      pex: false,
      utp: false,
    }),
  );
  startup.defer(() => nativeBinding.close(session));
  nativeBinding.command(
    session,
    JSON.stringify({
      id: parsed.infoHash,
      op: "add",
      savePath: directory,
      source: Buffer.from(torrentFile).toString("base64"),
    }),
  );
  nativeBinding.command(session, JSON.stringify({ id: parsed.infoHash, op: "admit" }));
  const snapshot = await waitFor(
    () => {
      const events = JSON.parse(nativeBinding.poll(session)) as NativeEvent[];
      const failure = events.find(
        (event) => event.type === "error" || event.type === "networkError",
      );
      if (failure) {
        throw new Error(failure.message ?? "The local peer failed to start");
      }
      return JSON.parse(
        nativeBinding.command(session, JSON.stringify({ op: "snapshot" })),
      ) as SessionSnapshot;
    },
    (current) => current.listening && current.torrents[0]?.done === true,
  );
  const resources = startup.move();
  return {
    bytes,
    filename: name,
    id: parsed.infoHash,
    magnet: `${toMagnetURI(parsed)}&x.pe=${options.bindAddress?.includes(":") ? `[${options.bindAddress}]` : (options.bindAddress ?? "127.0.0.1")}:${snapshot.port}`,
    torrentFile,
    [Symbol.asyncDispose]: resources.disposeAsync.bind(resources),
  };
}
