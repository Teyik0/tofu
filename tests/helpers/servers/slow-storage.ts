import { mock } from "bun:test";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import type * as NativeBinding from "../../../native/libtorrent/binding";

// Delay the native file-read callbacks so real storage verification spans queue ticks.
for (const operation of ["read", "readv"] as const) {
  Reflect.set(
    fs,
    operation,
    new Proxy(fs[operation], {
      apply(target, receiver, args) {
        const callback = args.at(-1);
        if (typeof callback !== "function") {
          return Reflect.apply(target, receiver, args);
        }
        return Reflect.apply(target, receiver, [
          ...args.slice(0, -1),
          (...values: unknown[]) => {
            setTimeout(() => Reflect.apply(callback, undefined, values), 50);
          },
        ]);
      },
    }),
  );
}

// Bun snapshots named builtin imports; instrument those bindings as well as the default SDK object.
mock.module("node:fs", () => ({ ...fs, default: fs }));

const entry = fileURLToPath(new URL("../../../runtime/tofu-libtorrent.node", import.meta.url));
const binding = require(entry) as typeof NativeBinding;
const checking = new WeakMap<NativeBinding.Session, Map<string, number>>();
const deferred = new WeakMap<NativeBinding.Session, NativeBinding.NativeEvent[]>();

// Delay publication of native check completion, preserving the real reads and hash results.
mock.module(entry, () => ({
  ...binding,
  command(session: NativeBinding.Session, requestJSON: string) {
    const request: { op: string; id?: string } = JSON.parse(requestJSON);
    if (request.id && (request.op === "admit" || request.op === "recheck")) {
      const deadlines = checking.get(session) ?? new Map<string, number>();
      deadlines.set(request.id, Date.now() + 1500);
      checking.set(session, deadlines);
    }
    const response = binding.command(session, requestJSON);
    if (request.op !== "snapshot" && request.op !== "snapshotTorrent") {
      return response;
    }
    const parsed: NativeBinding.SessionSnapshot | NativeBinding.TorrentSnapshot =
      JSON.parse(response);
    const torrents = "torrents" in parsed ? parsed.torrents : [parsed];
    for (const torrent of torrents) {
      if (torrent.hasMetadata && (checking.get(session)?.get(torrent.id) ?? 0) > Date.now()) {
        torrent.state = 1;
      }
    }
    return JSON.stringify(parsed);
  },
  poll(session: NativeBinding.Session) {
    const events: NativeBinding.NativeEvent[] = [
      ...(deferred.get(session) ?? []),
      ...JSON.parse(binding.poll(session)),
    ];
    const ready: NativeBinding.NativeEvent[] = [];
    const pending: NativeBinding.NativeEvent[] = [];
    for (const event of events) {
      if (
        event.id &&
        (event.type === "checked" || event.type === "done") &&
        (checking.get(session)?.get(event.id) ?? 0) > Date.now()
      ) {
        pending.push(event);
      } else {
        ready.push(event);
      }
    }
    deferred.set(session, pending);
    return JSON.stringify(ready);
  },
}));
