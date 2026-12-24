import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { Elysia } from "elysia";

import { apiPlugin } from "../..";
import { version } from "../../../../package.json";
import { logOperation } from "../../lib/logger.plugin";
import { accessPlugin } from "../access/plugin";
import type { Caller } from "../access/service";
import { routeTools } from "./helpers/tools";

const tools = routeTools(apiPlugin);

const handler = createMcpHandler(
  ({ authInfo }) => {
    const server = new McpServer(
      { name: "tofu", version },
      {
        instructions:
          "Tofu is a torrent client. Start with list_torrents and use its torrent and destination ids. To download something by name, call search_releases, then add_release with the id and sourceId of a result. Delete downloaded files only when the user asks for it.",
      },
    );
    for (const { annotations, call, description, inputSchema, name } of tools) {
      server.registerTool(name, { annotations, description, inputSchema }, async (input) => {
        const response = await call(input, authInfo?.extra?.caller as Caller);
        return {
          content: [{ text: await response.text(), type: "text" }],
          isError: !response.ok,
        };
      });
    }
    return server;
  },
  {
    legacy: "reject",
    onerror: (error) => logOperation("error", { component: "mcp", error, operation: "request" }),
  },
);

export const mcpPlugin = new Elysia({
  name: "tofu-mcp",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(accessPlugin)
  .post("/mcp", { parse: "none", personal: true }, ({ caller, request }) =>
    handler.fetch(request, {
      authInfo: { clientId: caller.principal, extra: { caller }, scopes: [], token: "" },
    }),
  );
