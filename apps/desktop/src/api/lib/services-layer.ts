import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";

import { accessLayer } from "../modules/access/services/access";
import { tailscaleLayer } from "../modules/access/tailscale";
import { lanLayer } from "../modules/access/tailscale/lan";
import { aniListLayer } from "../modules/anilist/service";
import { aniListCatalogLayer } from "../modules/anilist/services/catalog";
import { aniListNotificationsLayer } from "../modules/anilist/services/notifications";
import { aniListReleasesLayer } from "../modules/anilist/services/release-search";
import { automationLayer } from "../modules/automation/service";
import { releaseAutomationLayer } from "../modules/automation/services/release-automation";
import { stateJournalsLayer } from "../modules/dashboard/service";
import { openingsLayer } from "../modules/desktop/service";
import { destinationsLayer } from "../modules/destinations/service";
import { storageRootsLayer } from "../modules/destinations/services/storage-roots";
import { discoveryLayer } from "../modules/discovery/service";
import { librariesLayer } from "../modules/linked-libraries/service";
import { mediaLinksLayer } from "../modules/player/services/links";
import { playbackPositionsLayer } from "../modules/player/services/positions";
import { pluginsLayer } from "../modules/plugins/service";
import { qbittorrentImportLayer } from "../modules/qbittorrent-import/service";
import { remoteServersLayer } from "../modules/remote-servers/service";
import { telemetryLayer } from "../modules/telemetry/service";
import { torrentClientLayer } from "../modules/torrents/service";
import { torrentCompletionsLayer } from "../modules/torrents/services/completions";
import { torrentCreationLayer } from "../modules/torrents/services/creation";
import { torrentFoldersLayer } from "../modules/torrents/services/folders";
import { zigTorrentLayer } from "../modules/torrents/services/zigtorrent";
import { transmissionRpcLayer } from "../modules/transmission-rpc/service";
import { transmissionLayer } from "../modules/transmission/service";
import { updatesLayer } from "../modules/updates/service";
import { databaseLayer as rawDatabaseLayer } from "./db";
import { instanceLayer } from "./instance-layer";

// Only the main service graph owns the instance.
const databaseLayer = rawDatabaseLayer.pipe(Layer.provideMerge(instanceLayer));
// The torrent session and torrent creation share the process-wide native engine.
const torrents = torrentClientLayer.pipe(
  Layer.provideMerge(Layer.mergeAll(databaseLayer, zigTorrentLayer)),
);
const plugins = pluginsLayer.pipe(Layer.provideMerge(torrents));
const discovery = discoveryLayer.pipe(Layer.provideMerge(Layer.mergeAll(plugins, torrents)));
const automation = automationLayer.pipe(Layer.provideMerge(databaseLayer));
const releaseAutomation = releaseAutomationLayer.pipe(
  Layer.provideMerge(Layer.mergeAll(automation, discovery)),
);
const anilist = Layer.mergeAll(
  aniListCatalogLayer,
  aniListNotificationsLayer,
  aniListReleasesLayer,
).pipe(Layer.provideMerge(aniListLayer.pipe(Layer.provideMerge(releaseAutomation))));
// The access service releases its LAN state before the network companion stops.
const network = lanLayer.pipe(Layer.provideMerge(tailscaleLayer));
const access = accessLayer.pipe(Layer.provideMerge(Layer.mergeAll(databaseLayer, network)));
const storageRoots = storageRootsLayer.pipe(Layer.provideMerge(torrents));
const torrentFolders = torrentFoldersLayer.pipe(Layer.provideMerge(torrents));
const destinations = destinationsLayer.pipe(
  Layer.provideMerge(Layer.mergeAll(anilist, storageRoots, torrentFolders)),
);

export const servicesLayer = Layer.mergeAll(
  destinations,
  access,
  updatesLayer,
  openingsLayer.pipe(Layer.provide(torrents)),
  playbackPositionsLayer.pipe(Layer.provide(databaseLayer)),
  torrentCompletionsLayer.pipe(Layer.provide(torrents)),
  qbittorrentImportLayer.pipe(Layer.provide(torrents)),
  torrentCreationLayer.pipe(Layer.provide(torrents)),
  librariesLayer.pipe(Layer.provideMerge(access)),
  mediaLinksLayer.pipe(Layer.provideMerge(torrents)),
  remoteServersLayer,
  stateJournalsLayer.pipe(Layer.provide(Layer.mergeAll(plugins, torrents, remoteServersLayer))),
  telemetryLayer.pipe(Layer.provide(databaseLayer)),
  transmissionLayer.pipe(Layer.provideMerge(plugins)),
  transmissionRpcLayer.pipe(Layer.provide(storageRoots)),
).pipe(Layer.provide(FetchHttpClient.layer));
