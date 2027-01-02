import type { application } from "./app";
import { success } from "./assert";

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];

interface RpcTorrent {
  downloadDir: string;
  errorString: string;
  hashString: string;
  isFinished: boolean;
  labels: string[];
  leftUntilDone: number;
  name: string;
  secondsSeeding: number;
  seedIdleLimit: number;
  seedIdleMode: number;
  seedRatioLimit: number;
  seedRatioMode: number;
  status: number;
  totalSize: number;
}

export function importable(torrent: RpcTorrent | undefined) {
  return (
    torrent !== undefined &&
    torrent.errorString === "" &&
    torrent.totalSize > 0 &&
    ((torrent.leftUntilDone === 0 && [0, 5, 6].includes(torrent.status)) ||
      (torrent.isFinished && ![1, 2].includes(torrent.status)))
  );
}

export function basic(userName: string, password: string) {
  return `Basic ${Buffer.from(`${userName}:${password}`).toString("base64")}`;
}

export async function connect(client: Client, userName: string, canDeleteFiles = true) {
  const { device, password } = success(
    await client.access.downloaders.post({ canDeleteFiles, userName }),
  );
  return { authorization: basic(userName, password), id: device.id };
}

export async function openedStatus(rpc: ReturnType<typeof downloader>) {
  return (await rpc.open()).status;
}

export function downloader(url: string, authorization: string, extra: Record<string, string> = {}) {
  const endpoint = `${url}/transmission/rpc`;
  const open = () => fetch(endpoint, { headers: { ...extra, authorization } });
  const call = async (method: string, input?: Record<string, unknown>) => {
    const session = (await open()).headers.get("x-transmission-session-id") ?? "";
    const response = await fetch(endpoint, {
      body: JSON.stringify({ arguments: input, method }),
      headers: {
        ...extra,
        authorization,
        "content-type": "application/json",
        "x-transmission-session-id": session,
      },
      method: "POST",
    });
    if (response.status !== 200) {
      throw new Error(`The RPC endpoint answered ${response.status}`);
    }
    return (await response.json()) as { arguments: Record<string, unknown>; result: string };
  };
  const torrents = async (ids?: string[]) => {
    const { arguments: output } = await call("torrent-get", { ids });
    return output.torrents as RpcTorrent[];
  };
  return { call, open, torrents };
}
