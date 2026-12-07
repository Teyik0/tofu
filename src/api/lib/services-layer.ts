import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";

import { accessLayer } from "../modules/access/layer";
import { tailscaleLayer } from "../modules/access/tailscale";
import { lanLayer } from "../modules/access/tailscale/lan";
import { aniListCatalogLayer } from "../modules/anilist/catalog-service";
import { aniListNotificationsLayer } from "../modules/anilist/notification-service";
import { aniListReleasesLayer } from "../modules/anilist/release-search";
import { aniListLayer } from "../modules/anilist/service";
import { releaseAutomationLayer } from "../modules/automation/release-automation";
import { automationLayer } from "../modules/automation/service";
import { stateJournalsLayer } from "../modules/dashboard/state-journals";
import { openingsLayer } from "../modules/desktop/opening";
import { destinationsLayer } from "../modules/destinations/service";
import { storageRootsLayer } from "../modules/destinations/storage-roots";
import { discoveryLayer } from "../modules/discovery/service";
import { librariesLayer } from "../modules/linked-libraries/service";
import { mediaLinksLayer } from "../modules/player/links";
import { playbackPositionsLayer } from "../modules/player/positions";
import { pluginsLayer } from "../modules/plugins/service";
import { remoteServersLayer } from "../modules/remote-servers/service";
import { torrentCreationLayer } from "../modules/torrents/creation";
import { torrentFoldersLayer } from "../modules/torrents/folders";
import { torrentClientLayer } from "../modules/torrents/layer";
import { zigTorrentLayer } from "../modules/torrents/zigtorrent";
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
  torrentCreationLayer.pipe(Layer.provide(torrents)),
  librariesLayer.pipe(Layer.provideMerge(access)),
  mediaLinksLayer.pipe(Layer.provideMerge(torrents)),
  remoteServersLayer,
  stateJournalsLayer.pipe(Layer.provide(Layer.mergeAll(torrents, remoteServersLayer))),
  transmissionLayer.pipe(Layer.provideMerge(databaseLayer)),
).pipe(Layer.provide(FetchHttpClient.layer));
