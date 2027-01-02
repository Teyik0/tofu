import { useMutation } from "@teyik0/furin/client";
import { useSetAtom } from "jotai";
import { startTransition, useActionState, useState } from "react";

import { api } from "../lib/client";
import { errorMessage } from "../lib/errors";
import { useRefresh } from "../lib/navigation";
import { themeAtom } from "../state/workspace";

type SettingsCommand =
  | { type: "update"; settings: NonNullable<Parameters<typeof api.settings.patch>[0]> }
  | { type: "browse"; moveFiles: boolean }
  | { type: "background" }
  | { type: "quit" }
  | { type: "open-logs" }
  | { type: "default-torrent-app" };

export function useSettingsAction() {
  const updateSettings = useMutation(api.settings.patch);
  const setDefaultTorrentApp = useMutation(api.desktop.associations.torrent.post);
  const runInBackground = useMutation(api.desktop.background.post);
  const quit = useMutation(api.desktop.quit.post);
  const chooseDirectory = useMutation(api.directory.post);
  const [feedback, setFeedback] = useState<string | null>(null);
  const refresh = useRefresh();
  const setTheme = useSetAtom(themeAtom);
  const saveSettings = async (patch: NonNullable<Parameters<typeof api.settings.patch>[0]>) => {
    const settings = await updateSettings.mutateAsync(patch);
    if (!settings) {
      throw new Error("Unable to update settings");
    }
    if (patch.theme !== undefined && "theme" in settings) {
      startTransition(() => setTheme(settings.theme));
    }
    await refresh();
    return settings;
  };
  const [actionError, dispatchAction, busy] = useActionState<string | null, SettingsCommand>(
    async (_previous, command) => {
      setFeedback(null);
      try {
        let patch: NonNullable<Parameters<typeof api.settings.patch>[0]>;
        switch (command.type) {
          case "open-logs": {
            const { data, error } = await api.desktop.logs.open.post();
            if (error) {
              throw error;
            }
            if (!data.opened) {
              throw new Error("Unable to open the logs folder");
            }
            return null;
          }
          case "default-torrent-app": {
            const result = await setDefaultTorrentApp.mutateAsync();
            if (!(result && "torrent" in result && result.torrent)) {
              throw new Error("Unable to change the default application for .torrent files");
            }
            setFeedback("Tofu is now the default application for .torrent files.");
            return null;
          }
          case "background":
            await runInBackground.mutateAsync();
            return null;
          case "quit":
            await quit.mutateAsync();
            setFeedback("Tofu is closing…");
            return null;
          case "browse": {
            const result = await chooseDirectory.mutateAsync();
            if (!result?.path) {
              return null;
            }
            patch = { downloadPath: result.path, moveFiles: command.moveFiles };
            break;
          }
          case "update":
            patch = command.settings;
            break;
          default:
            throw new Error("Unsupported settings action", { cause: command satisfies never });
        }
        await saveSettings(patch);
        return null;
      } catch (cause) {
        return errorMessage(cause, "Unable to update settings");
      }
    },
    null,
  );
  return {
    busy: busy || updateSettings.isPending,
    dispatchAction,
    error: busy || updateSettings.isPending ? null : actionError,
    feedback: busy ? null : feedback,
    saveSettings,
  };
}
