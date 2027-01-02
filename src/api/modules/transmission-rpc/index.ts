import { Effect } from "effect";
import { Elysia, ElysiaStatus } from "elysia";

import { httpPolicyPlugin } from "../../lib/http-policy";
import { RPC_PATH } from "../access/helpers/admission";
import { accessPlugin } from "../access/plugin";
import { transmissionRpcServicePlugin } from "./plugin";

function sessionConflict(sessionId: string) {
  return new Response("Send the request again with this X-Transmission-Session-Id.", {
    headers: { "x-transmission-session-id": sessionId },
    status: 409,
  });
}

export const transmissionRpcPlugin = new Elysia({
  name: "tofu-transmission-rpc",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(transmissionRpcServicePlugin)
  .use(accessPlugin)
  .use(httpPolicyPlugin)
  .get(RPC_PATH, { management: true, noStore: true, session: "rpc" }, ({ transmissionRpc }) =>
    sessionConflict(transmissionRpc.sessionId),
  )
  .post(
    RPC_PATH,
    { management: true, noStore: true, session: "rpc" },
    async ({ body, caller, request, server, transmissionRpc }) => {
      if (request.headers.get("x-transmission-session-id") !== transmissionRpc.sessionId) {
        return sessionConflict(transmissionRpc.sessionId);
      }
      server?.timeout(request, 0);
      const result = await Effect.runPromise(transmissionRpc.call(body, caller));
      return result instanceof ElysiaStatus
        ? { arguments: {}, result: result.response.detail }
        : { arguments: result, result: "success" };
    },
  );
