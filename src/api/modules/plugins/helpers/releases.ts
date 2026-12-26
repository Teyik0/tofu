import type { FeedRelease } from "../../discovery/model";
import { isCredentialPlugin } from "../model";

export function publicRelease(release: FeedRelease) {
  return isCredentialPlugin(release.sourceId) || release.privateDownload
    ? {
        ...release,
        downloadUrl: `private:${release.sourceId}:${release.id}`,
        pageUrl:
          release.privateDownload || release.pageUrl?.includes("apikey=") ? null : release.pageUrl,
      }
    : release;
}
