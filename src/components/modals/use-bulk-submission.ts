import { useState } from "react";

import type { LibraryTorrent } from "../../api/modules/torrents/helpers/projection";
import type { BulkAction } from "../../api/modules/torrents/model";
import { useBulkAction } from "../../hooks/use-bulk-action";
import type { LibraryReport } from "../../lib/bulk-report";
import type { ModalProps } from "./modal-form";
import { useModalSubmission } from "./modal-form";

export function useBulkSubmission(
  { close, data, done }: Pick<ModalProps, "close" | "data" | "done">,
  selected: LibraryTorrent[],
) {
  const runBulk = useBulkAction();
  const submission = useModalSubmission(done, close);
  const [failures, setFailures] = useState<LibraryReport["failures"]>([]);
  const live = new Map(data.torrents.map((torrent) => [torrent.id, torrent]));
  const remaining = selected.flatMap(({ addedAt, id }) => {
    const torrent = live.get(id);
    return torrent?.addedAt === addedAt ? [torrent] : [];
  });
  const torrents = remaining.length > 0 ? remaining : selected;
  const submit = (
    actions: () => BulkAction | BulkAction[] | Promise<BulkAction | null>,
    succeeded?: () => void,
  ) =>
    submission.submit(async () => {
      setFailures([]);
      if (remaining.length === 0) {
        throw new Error(
          "Nothing was changed: the selected torrents were removed or added again meanwhile. Close this dialog and select them again.",
        );
      }
      const planned = await actions();
      if (planned === null) {
        return null;
      }
      for (const action of [planned].flat()) {
        // biome-ignore lint/performance/noAwaitInLoops: A failure keeps the actions after it from running.
        const failed = await runBulk(action, torrents);
        if (failed) {
          setFailures(failed.failures);
          throw new Error(failed.message);
        }
      }
      succeeded?.();
      return { destinationId: null, id: null };
    });
  return { error: submission.error, failures, submit, torrents };
}
