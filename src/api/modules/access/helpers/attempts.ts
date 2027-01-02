import { LOOPBACK_PEER } from "./admission";

const WINDOW = 60_000;
const LIMIT = 30;

export function clientAddress(
  request: Request,
  peerAddress: string | undefined,
  { forwarding, trustedProxies }: { forwarding: boolean; trustedProxies: string[] },
) {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  if (
    forwarding &&
    forwarded &&
    peerAddress &&
    (LOOPBACK_PEER.test(peerAddress) || trustedProxies.includes(peerAddress))
  ) {
    return forwarded;
  }
  return peerAddress ?? "unknown";
}

export function attemptLimiter() {
  const clients = new Map<string, number[]>();
  return {
    limited(client: string, now: number) {
      for (const [key, times] of clients) {
        const recent = times.filter((time) => now - time < WINDOW);
        if (recent.length) {
          clients.set(key, recent);
        } else {
          clients.delete(key);
        }
      }
      return (clients.get(client)?.length ?? 0) >= LIMIT;
    },
    record(client: string, now: number) {
      clients.set(client, [...(clients.get(client) ?? []), now]);
    },
  };
}
