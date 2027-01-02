/** External provider endpoints Tofu calls, and the origins it trusts for GitHub release assets. */
export const providers = {
  aniList: "https://graphql.anilist.co",
  aniListToken: "https://anilist.co/api/v2/oauth/token",
  aniZip: "https://api.ani.zip/mappings",
  c411: "https://c411.org/api/torznab",
  gitHub: "https://api.github.com",
  gitHubAssetOrigins: [
    "https://release-assets.githubusercontent.com",
    "https://objects.githubusercontent.com",
  ],
  nyaa: "https://nyaa.si/",
  postHog: "https://eu.i.posthog.com",
  tsundere: "https://tsundere.to/api/v1/feed.json",
  v3x: "https://api.v3x.club/torznab/api",
};
