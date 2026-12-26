import { once } from "node:events";

const { default: Server } = await import(
  Bun.resolveSync("bittorrent-tracker/server", import.meta.dir)
);

/** The unmodified tracker SDK brokers actual WebRTC offers, without TCP/UDP peer endpoints. */
export async function rtcTracker() {
  const errors: Error[] = [];
  const tracker = new Server({ http: false, stats: false, udp: false, ws: true });
  tracker.on("error", (error: Error) => errors.push(error));
  const listening = once(tracker, "listening");
  tracker.listen(0, "127.0.0.1");
  await listening;
  return {
    errors,
    url: `ws://127.0.0.1:${tracker.http.address().port}`,
    async [Symbol.asyncDispose]() {
      await new Promise<void>((resolve) => tracker.close(resolve));
    },
  };
}
