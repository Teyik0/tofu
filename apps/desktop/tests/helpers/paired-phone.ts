import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import type { DeviceRole } from "../../src/api/modules/access/model";
import type { application } from "./app";
import { sessionCookie, success } from "./assert";

type Server = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>;

export async function pairPhone(
  { client, url }: Pick<Server, "client" | "url">,
  grants: { canDeleteFiles: boolean; role: DeviceRole },
) {
  const invitation = success(
    await client.access.invitations.post({ ...grants, expiresInMinutes: 10, label: "Phone" }),
  );
  const sharing = await client.connections.put({
    enabled: true,
    proxyOrigin: "https://tofu.example.test",
    transport: "proxy",
  });
  success(sharing);
  const owner = treaty<Api>(url, {
    headers: { cookie: sessionCookie(sharing.response), origin: url },
  }).api;
  const paired = await client.auth.pair.post(
    {
      kind: "browser",
      label: "Phone",
      nonce: crypto.randomUUID().replaceAll("-", ""),
      secret: invitation.secret,
    },
    { headers: { origin: url } },
  );
  const pairing = success(paired);
  if (!("device" in pairing)) {
    throw new Error("The invitation was not redeemed");
  }
  const phone = treaty<Api>(url, {
    headers: { cookie: sessionCookie(paired.response), origin: url },
  }).api;
  return { device: owner.access.devices({ id: pairing.device.id }), owner, phone };
}
