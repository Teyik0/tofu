import { desktopContext } from "@teyik0/furin-electrobun/server";
import { furinSync } from "@teyik0/furin/sync";
import { Elysia, ElysiaStatus } from "elysia";
import * as v from "valibot";

import { TORRENT_CURSOR_HEADER } from "../../../lib/protocol";
import { sync } from "../../../sync";
import { httpPolicyPlugin } from "../../lib/http-policy";
import { accessPlugin } from "../access/plugin";
import { mcpToolPlugin } from "../mcp/helpers/tools";
import { pluginRegistryPlugin } from "../plugins/plugin";
import { hostDetail, hostState, libraryState } from "../torrents/helpers/projection";
import { torrentServicePlugin } from "../torrents/plugin";

export const dashboardPlugin = new Elysia({
  name: "tofu-dashboard-api",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(desktopContext)
  .use(torrentServicePlugin)
  .use(pluginRegistryPlugin)
  .use(accessPlugin)
  .use(mcpToolPlugin)
  .use(httpPolicyPlugin)
  .use(furinSync(sync))
  .guard({ idempotent: false })
  .get(
    "/state",
    {
      mcp: {
        description:
          'List every torrent with its progress and state, and the destinations downloads are saved to. Send detail: "false" to leave out the files of the first torrent.',
        name: "list_torrents",
      },
      noStore: true,
      playback: true,
      query: v.strictObject({ detail: v.optional(v.string()), selected: v.optional(v.string()) }),
    },
    async ({ access, caller, desktop, plugins, torrents, query, request }) => {
      const state = await torrents.refreshSnapshot(1000);
      const selected = query.selected ?? state.torrents[0]?.id;
      const detail =
        query.detail !== "false" &&
        selected &&
        state.torrents.some((torrent) => torrent.id === selected)
          ? torrents.detail(selected)
          : null;
      const identity = access.identity();
      if (detail instanceof ElysiaStatus) {
        return detail;
      }
      const host =
        caller.kind === "owner" ||
        (caller.kind === "device" && caller.device.role === "administration");
      return {
        ...libraryState(state, detail, { id: identity.serverId, name: identity.name }, (library) =>
          torrents.libraryChanges(library, request.headers.get(TORRENT_CURSOR_HEADER)),
        ),
        detailHost: host && detail ? hostDetail(detail, torrents.seedingGoal(detail)) : null,
        host: host ? hostState(state, plugins.snapshot()) : null,
        viewer:
          caller.kind === "in-process"
            ? null
            : access.sessionView(caller, {
                native: desktop !== null,
                remoteAccess: access.policy().enabled,
              }),
      };
    },
  )
  .get("/host", { administration: true }, async ({ plugins, torrents }) =>
    hostState(await torrents.refreshSnapshot(1000), plugins.snapshot()),
  );
