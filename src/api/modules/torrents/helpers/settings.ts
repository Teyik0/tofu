import { isAbsolute, resolve as resolvePath } from "node:path";

import { ElysiaStatus, problem } from "elysia";

import type { EngineContext } from "./entries";
import type { TorrentMoves } from "./moves";
import { resolveTorrentNetwork } from "./network";
import { defaultTorrentNetwork } from "./network-model";
import type { NetworkSession } from "./network-session";
import type { TorrentPersistence } from "./persistence";
import type { TorrentQueue } from "./queue";
import type { SettingsInput } from "./settings-model";
import type { EngineTelemetry } from "./telemetry";

/** Applies validated engine settings and reconciles transfers as one operation. */
export function engineSettingsUpdate(
  ctx: EngineContext,
  parts: {
    moves: TorrentMoves;
    network: NetworkSession;
    persistence: TorrentPersistence;
    queue: TorrentQueue;
    telemetry: EngineTelemetry;
  },
) {
  const { settings: engineSettings, state } = ctx;
  const { prepareIncompleteFolder, saveDestination } = parts.moves;
  const { reconfigureNetwork } = parts.network;
  const { config } = parts.persistence;
  const { applyBandwidth, reconcileQueue } = parts.queue;
  const { diskSpace, publicSettings } = parts.telemetry;

  /** The requested network, keeping the stored proxy password unless it is replaced or cleared. */
  function requestedNetwork(settings: SettingsInput) {
    const currentNetwork = engineSettings.network ?? defaultTorrentNetwork;
    if (!(settings.network || settings.clearProxyPassword)) {
      return null;
    }
    const proxy = settings.network?.proxy ?? currentNetwork.proxy;
    // A blank password keeps the stored one only for the same proxy endpoint and user.
    const sameProxy =
      proxy.host === currentNetwork.proxy.host &&
      proxy.port === currentNetwork.proxy.port &&
      proxy.username === currentNetwork.proxy.username;
    return {
      ...(settings.network ?? currentNetwork),
      proxy: {
        ...proxy,
        password: settings.clearProxyPassword
          ? ""
          : proxy.password || (sameProxy ? currentNetwork.proxy.password : ""),
      },
    };
  }

  /** Replaces each provided setting; omitted ones keep their current value. */
  function mergeSettings(settings: SettingsInput) {
    Object.assign(engineSettings, {
      alternateSpeed: settings.alternateSpeed ?? engineSettings.alternateSpeed,
      deleteTorrentFileAfterAdd:
        settings.deleteTorrentFileAfterAdd ?? engineSettings.deleteTorrentFileAfterAdd,
      downloadLimit: settings.downloadLimit ?? engineSettings.downloadLimit,
      downloadPath:
        settings.downloadPath === undefined
          ? engineSettings.downloadPath
          : resolvePath(settings.downloadPath),
      incompletePath:
        settings.incompletePath === undefined
          ? engineSettings.incompletePath
          : settings.incompletePath && resolvePath(settings.incompletePath),
      notifyOnCompletion: settings.notifyOnCompletion ?? engineSettings.notifyOnCompletion,
      queue: settings.queue ?? engineSettings.queue,
      runInBackground: settings.runInBackground ?? engineSettings.runInBackground,
      seeding: settings.seeding ?? engineSettings.seeding,
      seedingConnectionMode: settings.seedingConnectionMode ?? engineSettings.seedingConnectionMode,
      theme: settings.theme ?? engineSettings.theme,
      trackerSeeding: settings.trackerSeeding ?? engineSettings.trackerSeeding,
      uploadLimit: settings.uploadLimit ?? engineSettings.uploadLimit,
    });
  }

  /** Moves the default tab to the requested download folder. */
  async function saveDefaultFolder(settings: SettingsInput) {
    const destination = state.destinations.get("default");
    if (destination && settings.downloadPath !== undefined) {
      return await saveDestination("default", {
        downloadPath: settings.downloadPath,
        moveFiles: settings.moveFiles,
        name: destination.name,
      });
    }
  }

  async function invalidFolder(settings: SettingsInput) {
    if (settings.downloadPath !== undefined && !isAbsolute(settings.downloadPath)) {
      return problem(400, { detail: "The folder must be an absolute path" });
    }
    return await prepareIncompleteFolder(settings.incompletePath);
  }

  async function updateSettings(settings: SettingsInput) {
    const invalid = await invalidFolder(settings);
    if (invalid) {
      return invalid;
    }
    const requested = requestedNetwork(settings);
    const resolvedNetwork = requested ? resolveTorrentNetwork(requested) : null;
    if (resolvedNetwork instanceof ElysiaStatus) {
      return resolvedNetwork;
    }
    // The network change restores the previous network when it fails; moving the default folder
    // cannot be undone, so it only runs once the network is applied.
    if (resolvedNetwork) {
      const reconfigured = await reconfigureNetwork(resolvedNetwork);
      if (reconfigured instanceof ElysiaStatus) {
        const resumed = await reconcileQueue();
        return resumed instanceof ElysiaStatus ? resumed : reconfigured;
      }
    }
    const saved = await saveDefaultFolder(settings);
    if (saved instanceof ElysiaStatus) {
      return saved;
    }
    mergeSettings(settings);
    applyBandwidth(Date.now());
    config("settings", engineSettings);
    const reconciled = await reconcileQueue();
    if (reconciled instanceof ElysiaStatus) {
      return reconciled;
    }
    await diskSpace();
    return publicSettings();
  }

  return { updateSettings };
}
