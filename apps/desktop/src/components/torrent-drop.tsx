import { useMutation } from "@teyik0/furin/client";
import { useRouter } from "@teyik0/furin/link";
import { useSetAtom } from "jotai";
import { DownloadIcon } from "lucide-react";
import { useCallback, useEffectEvent, useRef, useState } from "react";

import { api } from "../lib/client";
import { errorMessage } from "../lib/errors";
import { showTorrent, useRefresh } from "../lib/navigation";
import { playSoundCue } from "../lib/sound-cues";
import { modalAtom } from "../state/workspace";
import { Alert, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";

export function TorrentDrop({
  activeDestination,
  serverId,
}: {
  activeDestination: string | null;
  serverId: string;
}) {
  const open = useSetAtom(modalAtom);
  const router = useRouter();
  const refresh = useRefresh();
  const upload = useMutation(api.torrents.file.post);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const depth = useRef(0);
  const dropped = useEffectEvent(async (files: File[]) => {
    setError(null);
    if (activeDestination === null) {
      open({ files, type: "drop" });
      return;
    }
    let added: string | undefined;
    try {
      for (const file of files) {
        // biome-ignore lint/performance/noAwaitInLoops: add in order and stop on the first failed file.
        const result = await upload.mutateAsync({
          destinationId: activeDestination,
          file,
          paused: "false",
        });
        if (!(result && "id" in result)) {
          throw new Error("Unable to add the torrent");
        }
        added = result.id;
      }
      playSoundCue("added");
    } catch (cause) {
      setError(errorMessage(cause, "Unable to add the torrent"));
    } finally {
      await (added ? showTorrent(router, serverId, activeDestination, added) : refresh());
    }
  });
  // Stable ref callback: connects the window drag listeners once and removes them on unmount.
  const registerDropHandlers = useCallback(() => {
    const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files");
    const modalOpen = () =>
      document.querySelector('[role="dialog"][data-open], [role="alertdialog"][data-open]');
    const enter = (event: DragEvent) => {
      if (hasFiles(event) && !modalOpen()) {
        event.preventDefault();
        depth.current += 1;
        setDragging(true);
      }
    };
    const over = (event: DragEvent) => {
      if (hasFiles(event)) {
        event.preventDefault();
        if (event.dataTransfer) {
          event.dataTransfer.dropEffect = "copy";
        }
      }
    };
    const leave = (event: DragEvent) => {
      if (hasFiles(event)) {
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) {
          setDragging(false);
        }
      }
    };
    const drop = (event: DragEvent) => {
      if (!hasFiles(event)) {
        return;
      }
      event.preventDefault();
      depth.current = 0;
      setDragging(false);
      if (modalOpen()) {
        return;
      }
      const files = Array.from(event.dataTransfer?.files ?? []).filter((file) =>
        file.name.toLowerCase().endsWith(".torrent"),
      );
      if (files.length > 0) {
        void dropped(files);
      } else {
        setError("Drop a .torrent file.");
      }
    };
    const controller = new AbortController();
    const { signal } = controller;
    window.addEventListener("dragenter", enter, { signal });
    window.addEventListener("dragover", over, { signal });
    window.addEventListener("dragleave", leave, { signal });
    window.addEventListener("drop", drop, { signal });
    return () => controller.abort();
  }, []);
  return (
    <>
      <span aria-hidden="true" className="hidden" ref={registerDropHandlers} />
      {dragging ? (
        <div className="border-primary text-primary pointer-events-none fixed inset-3 z-60 flex flex-col items-center justify-center gap-4 rounded-[16px] border-2 border-dashed bg-[color-mix(in_srgb,var(--background)_92%,transparent)]">
          <DownloadIcon className="size-9" />
          <p>Drop your .torrent files</p>
        </div>
      ) : null}
      {error !== null && (
        <Alert
          className="fixed right-6 bottom-6 z-60 w-[min(420px,calc(100vw-48px))]"
          variant="destructive"
        >
          <AlertDescription>
            {error}
            <Button onClick={() => setError(null)} size="sm" variant="ghost">
              Close
            </Button>
          </AlertDescription>
        </Alert>
      )}
    </>
  );
}
