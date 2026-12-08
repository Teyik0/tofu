import * as v from "valibot";

const resolverProtocol = /^https?:\/\//iu;
const port = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(65_535));

export const torrentNetworkSchema = v.strictObject({
  bindAddress: v.pipe(v.string(), v.maxLength(128)),
  bindInterface: v.pipe(v.string(), v.maxLength(256)),
  blocklist: v.pipe(v.string(), v.maxLength(2_000_000)),
  dht: v.boolean(),
  dhtPort: port,
  encryption: v.picklist(["disabled", "preferred", "required"]),
  listenPort: port,
  lsd: v.boolean(),
  maxConnections: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(10_000)),
  maxConnectionsPerTorrent: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000)),
  natPmp: v.boolean(),
  natUpnp: v.boolean(),
  pex: v.boolean(),
  proxy: v.strictObject({
    dnsResolver: v.optional(
      v.pipe(
        v.string(),
        v.maxLength(2048),
        v.url(),
        v.check((value) => resolverProtocol.test(value), "Use an HTTP or HTTPS DNS resolver"),
      ),
    ),
    host: v.pipe(v.string(), v.maxLength(253)),
    password: v.pipe(v.string(), v.maxLength(1024)),
    port,
    type: v.picklist(["none", "http", "socks5"]),
    username: v.pipe(v.string(), v.maxLength(255)),
  }),
  utp: v.boolean(),
});

export type TorrentNetworkConfig = v.InferOutput<typeof torrentNetworkSchema>;

export const defaultTorrentNetwork: TorrentNetworkConfig = {
  bindAddress: "",
  bindInterface: "",
  blocklist: "",
  dht: true,
  dhtPort: 0,
  encryption: "preferred",
  listenPort: 0,
  lsd: true,
  maxConnections: 80,
  maxConnectionsPerTorrent: 40,
  natPmp: true,
  natUpnp: true,
  pex: true,
  proxy: {
    dnsResolver: "https://cloudflare-dns.com/dns-query",
    host: "",
    password: "",
    port: 1080,
    type: "none",
    username: "",
  },
  // The native engine paces uTP with LEDBAT and shares the listener port with TCP.
  utp: true,
};
