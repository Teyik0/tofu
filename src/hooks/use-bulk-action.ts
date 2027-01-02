import { useMutation } from "@teyik0/furin/client";

import type { LibraryTorrent } from "../api/modules/torrents/helpers/projection";
import type { BulkAction } from "../api/modules/torrents/model";
import { bulkFailureReport } from "../lib/bulk-report";
import { api } from "../lib/client";

export function useBulkAction() {
  const bulk = useMutation(api.bulk.post);
  return async (input: BulkAction, torrents: LibraryTorrent[]) => {
    const response = await bulk.mutateAsync(input);
    if (!response) {
      throw new Error("The server did not report the result of this action");
    }
    return bulkFailureReport(input.action, response.results, torrents);
  };
}
