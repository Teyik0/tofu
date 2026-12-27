import "@fontsource-variable/geist-mono";
import "@fontsource-variable/schibsted-grotesk";
import "../styles.css";

import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";

import { WorkspaceLayout } from "../components/workspace-layout";
import { api } from "../lib/client";
import { parseLibrarySort } from "../lib/library-sort";
import type { DevicePreferences } from "../state/workspace";
import {
  anilistViewCookie,
  detailPositionCookie,
  librarySortCookie,
  libraryViewCookie,
} from "../state/workspace";
import { PageError } from "./-error";

export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .error(PageError)
  .loader(async ({ cookie, path }) => {
    // The device's layout choices come with the request so the first paint already uses them.
    const anilistView = cookie[anilistViewCookie]?.value;
    const preferences: DevicePreferences = {
      anilistView: anilistView === "compact" || anilistView === "list" ? anilistView : "cards",
      detailPosition: cookie[detailPositionCookie]?.value === "bottom" ? "bottom" : "right",
      librarySort: parseLibrarySort(cookie[librarySortCookie]?.value),
      libraryView: cookie[libraryViewCookie]?.value === "list" ? "list" : "tree",
    };
    if (["/pair", "/signed-out", "/session-transfer", "/reconnect"].includes(path)) {
      return { dashboard: null, preferences };
    }
    const { data, error } = await api.state.get({ query: { detail: "false" } });
    if (error) {
      throw error;
    }
    return { dashboard: data, preferences };
  })
  .layout(({ children, dashboard, preferences, path }) => (
    <html data-theme={dashboard?.appearance.theme ?? "system"} lang="en">
      <head>
        <link href="/favicon.ico" rel="icon" sizes="16x16 32x32 48x48" />
        <link href="/public/icon.png" rel="icon" sizes="256x256" type="image/png" />
        <link href="/public/apple-touch-icon.png" rel="apple-touch-icon" sizes="180x180" />
        <HeadContent />
      </head>
      <body>
        {dashboard ? (
          <WorkspaceLayout loaded={dashboard} path={path} preferences={preferences}>
            {children}
          </WorkspaceLayout>
        ) : (
          children
        )}
        <Scripts />
      </body>
    </html>
  ));
