import { useMutation } from "@teyik0/furin/client";
import { useState } from "react";

import type {
  LibraryTorrent,
  LibraryTorrentDetail,
  LiveState,
} from "../api/modules/torrents/helpers/projection";
import type { FilePriority } from "../api/modules/torrents/helpers/types";
import { api } from "../lib/client";
import { errorMessage } from "../lib/errors";
import type { ModalKind } from "../state/workspace";

export interface DetailActionsProps {
  act: (id: string, task: () => Promise<unknown>) => Promise<void>;
  busy: boolean;
  data: LiveState;
  open: (modal: ModalKind) => void;
  torrent: LibraryTorrent & LibraryTorrentDetail;
}

export function useDetailActions({ torrent }: Pick<DetailActionsProps, "torrent">) {
  const endpoint = api.torrents({ id: torrent.id });
  const pause = useMutation(endpoint.pause.post);
  const resume = useMutation(endpoint.resume.post);
  const verify = useMutation(endpoint.verify.post);
  const repair = useMutation(endpoint.repair.post);
  const reveal = useMutation(endpoint.reveal.post);
  const announce = useMutation(endpoint.announce.post);
  const setPriority = useMutation((index: number, priority: FilePriority) =>
    endpoint.files({ index }).put({ priority }),
  );
  const setTrackers = useMutation(endpoint.trackers.put);
  const [fileError, setFileError] = useState<string | null>(null);
  const [savingFile, setSavingFile] = useState<number | null>(null);
  const downloadFile = async (index: number, name: string) => {
    setFileError(null);
    setSavingFile(index);
    try {
      const availability = await endpoint.files({ index }).availability.get();
      if (availability.error) {
        throw availability.error;
      }
      const link = document.createElement("a");
      link.href = `/api/torrents/${torrent.id}/files/${index}/content`;
      link.download = name;
      link.click();
    } catch (cause) {
      setFileError(errorMessage(cause, "Unable to save the file"));
    } finally {
      setSavingFile(null);
    }
  };
  return {
    announce,
    downloadFile,
    fileError,
    pause,
    repair,
    resume,
    reveal,
    savingFile,
    setPriority,
    setTrackers,
    tabs: ["Files", "Peers", "Trackers", "Information", "Settings"],
    trackerLabels: {
      announcing: "Announcing…",
      error: "Error",
      paused: "Paused",
      waiting: "Waiting",
      working: "Connected",
    },
    verify,
  };
}
