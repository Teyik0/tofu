import { getDeepError, getInput, handleSubmit, useField, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import { FrownIcon, MehIcon, SmileIcon } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import * as v from "valibot";

import type { AniListEditor } from "../../api/modules/anilist/helpers/editor";
import type { AniListMedia } from "../../api/modules/anilist/helpers/types";
import type { AniListListUpdate } from "../../api/modules/anilist/model";
import { aniListEntrySchema } from "../../api/modules/anilist/model";
import type { AniListSaveState } from "../../lib/anilist-autosave";
import { createAniListAutosave } from "../../lib/anilist-autosave";
import { aniListScoreScales } from "../../lib/anilist-score";
import { api } from "../../lib/client";

function initialValues(editor: AniListEditor): AniListListUpdate {
  const { entry } = editor;
  return {
    progress: entry?.progress ?? 0,
    status: entry?.status ?? "PLANNING",
    ...Object.fromEntries(
      (
        ["score", "repeat", "priority", "private", "hiddenFromStatusLists", "notes"] as const
      ).flatMap((key) => (entry && entry[key] !== null ? [[key, entry[key]]] : [])),
    ),
    customLists: entry?.customLists ?? [],
    ...(entry?.startedAt ? { startedAt: entry.startedAt } : {}),
    ...(entry?.completedAt ? { completedAt: entry.completedAt } : {}),
    ...(editor.options.advancedScoringEnabled
      ? {
          advancedScores: editor.options.advancedScoring.map(
            (name) => entry?.advancedScores.find((item) => item.name === name)?.score ?? 0,
          ),
        }
      : {}),
  };
}
export interface AniListListEditorProps {
  action: (task: () => Promise<void>) => void;
  busy: boolean;
  editor: AniListEditor;
  media: AniListMedia;
  removed: () => Promise<void>;
  saved: () => Promise<AniListEditor>;
}

export function useAniListListEditor({
  editor,
  media,
  saved,
}: Pick<AniListListEditorProps, "editor" | "media" | "saved">) {
  const format = editor.options.scoreFormat;
  const scoreMaximum = format ? aniListScoreScales[format].max : 10;
  const form = useForm({
    initialInput: { values: initialValues(editor) },
    schema: v.object({
      values: v.pipe(
        aniListEntrySchema,
        v.check(
          (value) => format === null || value.score === undefined || value.score <= scoreMaximum,
          `Score must not exceed ${scoreMaximum}`,
        ),
        v.check(
          (value) => value.progress === undefined || value.progress <= (media.episodes ?? 10_000),
          "Progress must not exceed the episode count",
        ),
        v.check(
          (value) =>
            format === null ||
            value.score === undefined ||
            (format === "POINT_10_DECIMAL"
              ? Math.abs(value.score * 10 - Math.round(value.score * 10)) < 1e-8
              : Number.isInteger(value.score)),
          "Enter a score in the selected scoring format",
        ),
      ),
    }),
  });
  const field = useField(form, { path: ["values"] });
  const values = field.input as AniListListUpdate;
  const [progressEdited, setProgressEdited] = useState(false);
  // An anime outside the list has no status until one is picked or another edit adds it.
  const [statusPicked, setStatusPicked] = useState(false);
  const [saveState, setSaveState] = useState<AniListSaveState>({ error: null, status: "idle" });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const saveEntry = useMutation((body: AniListListUpdate) =>
    api.anilist.entries({ mediaId: media.mediaId }).editor.put(body),
  );
  const deleteEntry = useMutation(() =>
    api.anilist.entries({ mediaId: media.mediaId }).editor.delete(),
  );
  // Typed fields stay local until they blur; every other control saves as soon as it changes.
  const unsaved = useRef<AniListListUpdate>({});
  const latest = useRef({ listed: editor.entry !== null, saved, values });
  // Event-time view of the form, cached the way React caches the freshest effect-event callback:
  // written while rendering so queued autosaves always observe the committed values, and never read
  // during render.
  latest.current = { listed: latest.current.listed || editor.entry !== null, saved, values };
  const [autosave] = useState(() =>
    createAniListAutosave({
      report: setSaveState,
      write: async (changes) => {
        const { listed, values: current } = latest.current;
        // The first write creates the entry, so it carries the whole form.
        await saveEntry.mutateAsync(listed ? changes : { ...current, ...changes });
        latest.current.listed = true;
        await latest.current.saved();
      },
    }),
  );
  const edit = (patch: AniListListUpdate) => {
    unsaved.current = { ...unsaved.current, ...patch };
    field.onChange({ ...getInput(form).values, ...patch });
  };
  const save = useCallback(async () => {
    const changes = unsaved.current;
    if (!Object.keys(changes).length) {
      return;
    }
    unsaved.current = {};
    // The first write must include edits made before React commits the next render.
    latest.current.values = getInput(form).values as AniListListUpdate;
    await autosave.save(changes);
  }, [autosave, form]);
  const commit = useMemo(() => handleSubmit(form, save), [form, save]);
  const change = (patch: AniListListUpdate) => {
    edit(patch);
    void commit();
  };
  // Push pending edits to AniList as the editor leaves the screen. This runs synchronously with the
  // unmount commit so the save starts before the modal is discarded.
  const flushRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) {
        return;
      }
      return () => {
        void commit();
      };
    },
    [commit],
  );
  const mediaProgress = "progress" in media ? (media.progress as number) : null;
  const scoreIcons = [
    { icon: SmileIcon, label: "Happy", sentiment: "positive", value: 3 },
    { icon: MehIcon, label: "Neutral", sentiment: "neutral", value: 2 },
    { icon: FrownIcon, label: "Unhappy", sentiment: "negative", value: 1 },
  ];

  return {
    autosave,
    change,
    commit,
    confirmDelete,
    deleteEntry,
    edit,
    flushRef,
    form,
    format,
    mediaProgress,
    progressEdited,
    save,
    saveState,
    scoreIcons,
    scoreMaximum,
    setConfirmDelete,
    setProgressEdited,
    setStatusPicked,
    statusPicked,
    validationError: getDeepError(form),
    values,
  };
}
