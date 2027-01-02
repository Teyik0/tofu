import type { DesktopContext } from "@teyik0/furin-electrobun/host";
import { problem } from "elysia";

import type { InstanceProfile } from "../../../lib/instance";

type Associations = Pick<DesktopContext, "associations">;

const torrentFiles = { extension: "torrent", mimeType: "application/x-bittorrent" };

export async function setDefaultTorrentFileApp(profile: InstanceProfile, desktop: Associations) {
  if (profile !== "release") {
    return problem(409, {
      detail: "Use the installed release of Tofu to change default applications",
    });
  }
  const requested = await desktop.associations.requestDefault(torrentFiles);
  if (requested.status !== "confirmed") {
    return problem(409, {
      detail: "Choose Tofu for .torrent files in your system's default application settings",
    });
  }
  const confirmed = await desktop.associations.read(torrentFiles);
  if (
    confirmed.status !== "confirmed" ||
    !requested.application ||
    confirmed.application !== requested.application
  ) {
    return problem(409, {
      detail:
        "The system did not confirm Tofu as the default for .torrent files. Move Tofu to Applications and try again.",
    });
  }
  return { torrent: confirmed.application };
}

export async function setDefaultTorrentApp(profile: InstanceProfile, desktop: Associations) {
  if (profile !== "release") {
    return problem(409, {
      detail: "Use the installed release of Tofu to change default applications",
    });
  }
  const torrent = await desktop.associations.requestDefault(torrentFiles);
  const magnet = await desktop.associations.requestDefault({ scheme: "magnet" });
  if (torrent.status !== "confirmed" || magnet.status !== "confirmed") {
    return problem(409, { detail: "Choose Tofu in your system's default application settings" });
  }
  const [magnetDefault, torrentDefault] = await Promise.all([
    desktop.associations.read({ scheme: "magnet" }),
    desktop.associations.read(torrentFiles),
  ]);
  const defaults = {
    magnet: magnetDefault.status === "confirmed" ? magnetDefault.application : null,
    torrent: torrentDefault.status === "confirmed" ? torrentDefault.application : null,
  };
  if (
    !(torrent.application && magnet.application) ||
    defaults.magnet !== magnet.application ||
    defaults.torrent !== torrent.application
  ) {
    return problem(409, {
      detail:
        process.platform === "darwin"
          ? "The system did not confirm both torrent associations. Move Tofu to Applications and try again."
          : "The system did not confirm Tofu as the default for .torrent files and magnet links. Try again.",
    });
  }
  return defaults;
}
