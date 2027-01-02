import "@fontsource-variable/schibsted-grotesk";
import "@/styles.css";
import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";

import { siteUrl } from "@/lib/site";

const title = "Tofu, a modern torrent client";
const description =
  "Watch files before they finish, find anything, bring your qBittorrent library and use it from your phone. Free and open source, on macOS, Windows and Linux.";

export const route = defineRootRoute()
  .config({ mode: "ssg" })
  .head(() => ({
    links: [{ href: `${siteUrl}/`, rel: "canonical" }],
    meta: [
      { title },
      { content: description, name: "description" },
      { content: "#121510", name: "theme-color" },
      { content: title, property: "og:title" },
      { content: description, property: "og:description" },
      { content: "website", property: "og:type" },
      { content: `${siteUrl}/`, property: "og:url" },
      { content: `${siteUrl}/public/share.jpg`, property: "og:image" },
      { content: "summary_large_image", name: "twitter:card" },
    ],
  }))
  .layout(({ children }) => (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  ));
