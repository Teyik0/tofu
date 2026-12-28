import { statfs } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";

import { Effect, Result } from "effect";

import type { EngineContext, EngineState } from "./entries";
import { buildDetail, entryStatus, summarizeTorrent } from "./entries";
import { defaultTorrentNetwork } from "./network-model";
import { localName } from "./projection";
import type { DashboardState, EngineChange } from "./types";

/** Change notifications, live counters and the dashboard projection of the engine state. */
export function engineTelemetry(ctx: EngineContext) {
  const { options: engineOptions, settings: engineSettings, state } = ctx;

  function changed(kind: EngineChange["kind"]) {
    if (kind === "state") {
      state.stateRevision += 1;
    } else {
      state.telemetryRevision += 1;
    }
    for (const listener of state.listeners) {
      listener({
        kind,
        stateRevision: state.stateRevision,
        telemetryRevision: state.telemetryRevision,
      });
    }
  }

  function subscribeChanges(listener: (change: EngineChange) => void) {
    state.listeners.add(listener);
    return () => {
      state.listeners.delete(listener);
    };
  }

  function measureTelemetry() {
    const values: EngineState["telemetryValues"] = [
      state.received,
      state.uploaded,
      state.client?.snapshot.downloadSpeed ?? 0,
      state.client?.snapshot.uploadSpeed ?? 0,
      state.freeSpace ?? -1,
    ];
    for (const entry of state.entries.values()) {
      values.push(
        entryStatus(entry),
        entry.torrent?.numPeers ?? 0,
        entry.torrent?.ready ? entry.torrent.progress : (entry.detail.progress ?? -1),
        entry.torrent?.waitingInEngineQueue ? 1 : 0,
      );
    }
    return values;
  }

  function publishTelemetry(now: number) {
    if (state.closed || now - state.lastTelemetryAt < 1000) {
      return;
    }
    state.lastTelemetryAt = now;
    const values = measureTelemetry();
    if (
      values.length !== state.telemetryValues.length ||
      values.some((value, index) => value !== state.telemetryValues[index])
    ) {
      state.telemetryValues = values;
      changed("telemetry");
    }
  }

  function queueTelemetry() {
    if (state.closed || state.telemetryTimer) {
      return;
    }
    state.telemetryTimer = setTimeout(
      () => {
        state.telemetryTimer = null;
        publishTelemetry(Date.now());
      },
      Math.max(0, 1000 - (Date.now() - state.lastTelemetryAt)),
    );
    state.telemetryTimer.unref();
  }

  function diskSpace() {
    if (!state.diskCheck) {
      state.lastDiskAt = Date.now();
      const pending = Promise.withResolvers<void>();
      state.diskCheck = pending.promise;
      const check = async () => {
        using completion = new DisposableStack();
        completion.defer(() => {
          state.diskCheck = null;
          pending.resolve();
        });
        // An unavailable volume reports unknown free space instead of failing the dashboard.
        const disk = await Effect.runPromise(
          Effect.result(
            Effect.tryPromise({
              catch: (cause) => cause,
              try: () => statfs(engineSettings.downloadPath),
            }),
          ),
        );
        state.freeSpace = Result.isSuccess(disk) ? disk.success.bavail * disk.success.bsize : null;
      };
      void check();
    }
    return state.diskCheck;
  }

  function publicSettings() {
    const network = engineSettings.network ?? defaultTorrentNetwork;
    return {
      ...engineSettings,
      network: { ...network, proxy: { ...network.proxy, password: "" } },
      networkHasProxyPassword: Boolean(network.proxy.password),
    };
  }

  function snapshot(selected: string | null, includeDetail?: boolean): DashboardState {
    const entries = [...state.entries.values()];
    const details = entries.map((entry) => summarizeTorrent(entry));
    const folders = Map.groupBy(state.destinations.values(), ({ downloadPath }) =>
      resolvePath(downloadPath),
    );
    const chosen = selected ? state.entries.get(selected) : entries[0];
    return {
      destinations: [...state.destinations.values()],
      detail: includeDetail !== false && chosen ? buildDetail(chosen) : null,
      history: [...state.history],
      session: {
        active: details.filter((detail) => !["paused", "queued", "error"].includes(detail.status))
          .length,
        alternateSpeedActive: state.alternateActive === true,
        dhtNodes: state.client?.snapshot.dhtNodes ?? 0,
        downloadSpeed: state.client?.snapshot.downloadSpeed ?? 0,
        engine: state.client?.snapshot.version ?? "zigtorrent",
        freeSpace: state.freeSpace,
        mode: engineOptions.mode,
        networkEffective: state.transport?.effective ?? null,
        networkError: state.networkError,
        peers: details.reduce((sum, detail) => sum + detail.peers, 0),
        port: state.client?.snapshot.port ?? 0,
        received: state.received,
        startedAt: state.startedAt,
        uploaded: state.uploaded,
        uploadSpeed: state.client?.snapshot.uploadSpeed ?? 0,
      },
      settings: publicSettings(),
      torrents: details.map(
        ({
          savePath,
          magnet,
          comment,
          createdBy,
          private: isPrivate,
          pieceLength,
          pieces,
          verifiedPieces,
          pieceMap,
          activeSeconds,
          seedSeconds,
          seedIdleSeconds,
          seeding,
          lastTransferAt,
          files,
          trackers,
          peerList,
          payloadUploaded,
          ...summary
        }) => ({
          ...summary,
          fileCount: files.length,
          folderIds: (folders.get(resolvePath(savePath)) ?? []).map(({ id }) => id),
          localName: localName(files, summary.name),
        }),
      ),
    };
  }

  async function refreshSnapshot(_maxAgeMs: number) {
    if (Date.now() - state.lastDiskAt >= 60_000) {
      await diskSpace();
    }
    return snapshot(null, false);
  }

  // Revisions are read through operations: Elysia decoration copies getter values.
  function stateRevision() {
    return state.stateRevision;
  }

  function telemetryRevision() {
    return state.telemetryRevision;
  }

  async function connectionDiagnostics() {
    return state.client ? await state.client.diagnostics() : null;
  }

  return {
    changed,
    connectionDiagnostics,
    diskSpace,
    measureTelemetry,
    publicSettings,
    publishTelemetry,
    queueTelemetry,
    refreshSnapshot,
    snapshot,
    stateRevision,
    subscribeChanges,
    telemetryRevision,
  };
}

export type EngineTelemetry = ReturnType<typeof engineTelemetry>;
