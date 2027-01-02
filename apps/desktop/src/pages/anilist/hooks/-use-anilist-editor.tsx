import { useState } from "react";

import type { AniListEditor } from "../../../api/modules/anilist/helpers/editor";
import { useMountedLoad } from "../../../hooks/use-mounted-load";
import { api } from "../../../lib/client";
import { errorMessage } from "../../../lib/errors";
import { useRefresh } from "../../../lib/navigation";

export function useAniListEditor(authenticated: boolean, mediaId: number) {
  const refresh = useRefresh();
  const [editor, setEditor] = useState<AniListEditor | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(authenticated);
  const [version, setVersion] = useState(0);
  // Explicit retry keys restart the committed request.
  const loadRef = useMountedLoad<HTMLDivElement>(
    [authenticated, mediaId, version],
    async (signal) => {
      if (!authenticated) {
        setEditor(null);
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const { data: value, error: failure } = await api.anilist
          .entries({ mediaId })
          .editor.get({ fetch: { signal } });
        if (failure) {
          throw failure;
        }
        if (!signal.aborted) {
          setEditor(value);
        }
      } catch (cause) {
        if (!signal.aborted) {
          setError(errorMessage(cause, "Unable to load your AniList entry"));
        }
      } finally {
        if (!signal.aborted) {
          setLoading(false);
        }
      }
    },
  );
  const reload = async () => {
    const { data: updated, error: failure } = await api.anilist.entries({ mediaId }).editor.get();
    if (failure) {
      throw failure;
    }
    setEditor(updated);
    await refresh();
    return updated;
  };

  return {
    editor,
    error,
    loading,
    loadRef,
    reload,
    retry: () => setVersion((value) => value + 1),
    setEditor,
  };
}
