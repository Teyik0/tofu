import { Effect } from "effect";

import { instance } from "../../../lib/instance";

const processName = /(?:^|[/\\"])qbittorrent(?:-nox)?(?:\.exe)?(?:"|\s*$)/imu;
const listCommand =
  process.platform === "win32"
    ? ["tasklist", "/fi", "imagename eq qbittorrent*", "/fo", "csv", "/nh"]
    : ["ps", "-A", "-o", "comm="];

export const qbittorrentRuns = Effect.fn("QbittorrentImport.qbittorrentRuns")(function* () {
  if (instance.container) {
    return null;
  }
  return yield* Effect.tryPromise(async (signal) => {
    const list = Bun.spawn(listCommand, { signal, stderr: "ignore", stdout: "pipe" });
    const names = await new Response(list.stdout).text();
    return (await list.exited) === 0 ? processName.test(names) : null;
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => null),
  );
});
