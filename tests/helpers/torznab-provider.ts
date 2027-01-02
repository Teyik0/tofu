import type { peer } from "./peer";

export const torznabKey = "private-torznab-key";

const standardCaps = `<caps><limits max="50" default="50"/><searching><search available="yes" supportedParams="q"/><tv-search available="yes" supportedParams="q,season,ep"/></searching></caps>`;
export const searchOnlyCaps = `<caps><searching><search available="yes" supportedParams="q"/><tv-search available="no" supportedParams="q"/></searching></caps>`;

export function torznabProvider(source?: Awaited<ReturnType<typeof peer>>) {
  const state: {
    caps: string;
    declaration: string;
    error: { body?: string; headers?: Record<string, string>; status: number } | null;
    extraItems: string;
    key: string;
    magnetRedirect: boolean;
    queries: Record<string, string>[];
  } = {
    caps: standardCaps,
    declaration: "",
    error: null,
    extraItems: "",
    key: torznabKey,
    magnetRedirect: false,
    queries: [],
  };
  const server: Bun.Server<undefined> = Bun.serve({
    fetch(request): Response {
      const url = new URL(request.url);
      const { apikey, ...query } = Object.fromEntries(url.searchParams);
      if (url.pathname === "/1/download" && source) {
        if (apikey !== state.key) {
          return new Response("Unauthorized", { status: 401 });
        }
        return state.magnetRedirect
          ? new Response(null, { headers: { location: source.magnet }, status: 301 })
          : new Response(new Uint8Array(source.torrentFile));
      }
      if (url.pathname !== "/1/api") {
        return new Response("<html>Prowlarr</html>", { headers: { "content-type": "text/html" } });
      }
      state.queries.push(query);
      if (state.error) {
        return new Response(state.error.body, state.error);
      }
      const xml = (body: string) =>
        new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
          headers: { "content-type": "application/xml" },
        });
      if (query.t === "caps") {
        return xml(state.caps);
      }
      if (apikey !== state.key) {
        return xml(`<error code="100" description="Invalid API Key ${apikey}"/>`);
      }
      const download = `${url.origin}/1/download?apikey=${state.key}&amp;file=1`;
      return xml(
        `${state.declaration}<rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><item><title>Example S01E02 VOSTFR 1080p x264</title><guid>${download}</guid><link>${download}</link><enclosure url="${download}" length="65536" type="application/x-bittorrent"/><torznab:attr name="seeders" value="12"/>${source ? `<torznab:attr name="infohash" value="${source.id}"/>` : ""}</item>${state.extraItems}</channel></rss>`,
      );
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  return {
    origin: server.url.origin,
    state,
    url: `${server.url.origin}/1/api`,
    [Symbol.asyncDispose]: () => server.stop(true),
  };
}
