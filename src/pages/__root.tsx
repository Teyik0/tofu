import "@fontsource-variable/geist-mono";
import "@fontsource-variable/schibsted-grotesk";
import "../styles.css";

import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";

import { WorkspaceLayout } from "../components/workspace-layout";
import { api } from "../lib/client";
import type { DetailPosition } from "../state/workspace";
import { detailPositionCookie } from "../state/workspace";
import { PageError } from "./-error";

export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .error(PageError)
  .loader(async ({ cookie, path }) => {
    // The device's detail position comes with the request so the first paint already uses it.
    const detailPosition: DetailPosition =
      cookie[detailPositionCookie]?.value === "bottom" ? "bottom" : "right";
    if (["/pair", "/signed-out", "/session-transfer", "/reconnect"].includes(path)) {
      return { dashboard: null, detailPosition };
    }
    const { data, error } = await api.state.get({ query: { detail: "false" } });
    if (error) {
      throw error;
    }
    return { dashboard: data, detailPosition };
  })
  .layout(({ children, dashboard, detailPosition, path }) => (
    <html data-theme={dashboard?.appearance.theme ?? "system"} lang="en">
      <head>
        <link href="/favicon.ico" rel="icon" sizes="16x16 32x32 48x48" />
        <link href="/public/icon.png" rel="icon" sizes="256x256" type="image/png" />
        <link href="/public/apple-touch-icon.png" rel="apple-touch-icon" sizes="180x180" />
        <HeadContent />
      </head>
      <body>
        {dashboard ? (
          <WorkspaceLayout detailPosition={detailPosition} loaded={dashboard} path={path}>
            {children}
          </WorkspaceLayout>
        ) : (
          children
        )}
        <Scripts />
      </body>
    </html>
  ));
