import type { peer } from "./peer";

export function rssProvider(source?: Pick<Awaited<ReturnType<typeof peer>>, "id" | "torrentFile">) {
  const state: {
    activeRequests: number;
    body: string;
    gate: ReturnType<typeof Promise.withResolvers<void>> | null;
    requests: string[];
    status: number;
  } = {
    activeRequests: 0,
    body: "",
    gate: null,
    requests: [],
    status: 200,
  };
  const server = Bun.serve({
    async fetch(request) {
      state.requests.push(request.url);
      if (new URL(request.url).pathname === "/release.torrent" && source) {
        return new Response(new Uint8Array(source.torrentFile), {
          headers: { "content-type": "application/x-bittorrent" },
        });
      }
      state.activeRequests += 1;
      if (state.gate) {
        await state.gate.promise;
      }
      state.activeRequests -= 1;
      return new Response(state.body, {
        headers: { "content-type": "application/rss+xml" },
        status: state.status,
      });
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  state.body = `<rss><channel><item><guid>${server.url.origin}/release?token=private-download-token</guid><title>Example - 01 VOSTFR 1080p x264</title><enclosure url="${server.url.origin}/release.torrent?token=private-download-token" length="65536"/>${source ? `<nyaa:infoHash>${source.id}</nyaa:infoHash>` : ""}</item><item><guid>other-release</guid><title>Other - 02 VOSTFR 720p</title><link>magnet:?xt=urn:btih:0000000000000000000000000000000000000001</link></item></channel></rss>`;
  return {
    state,
    url: `${server.url.origin}/feed.rss?token=private-feed-token`,
    async [Symbol.asyncDispose]() {
      state.gate?.resolve();
      await server.stop(true);
    },
  };
}
