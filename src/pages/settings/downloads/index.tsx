import { useField, useForm } from "@formisch/react";
import { defineRoute } from "@teyik0/furin";
import { useAtomValue } from "jotai";
import { FolderIcon } from "lucide-react";
import { startTransition } from "react";
import * as v from "valibot";

import { pathRowClass, rowClass, SettingsGroup, SettingsRow } from "../-settings-row";
import type { HostState, LibraryTorrent } from "../../../api/modules/torrents/helpers/projection";
import {
  bandwidthInputSchema,
  settingsSchema,
} from "../../../api/modules/torrents/helpers/settings-model";
import { AccessRequired, SettingsSkeleton } from "../../../components/access-required";
import { TrackerSeeding } from "../../../components/tracker-seeding";
import { TransferSettings } from "../../../components/transfer-settings";
import { Alert, AlertDescription } from "../../../components/ui/alert";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldTitle,
} from "../../../components/ui/field";
import { Input } from "../../../components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "../../../components/ui/input-group";
import { Switch } from "../../../components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "../../../components/ui/toggle-group";
import { useAutosaveField } from "../../../hooks/use-autosave-field";
import { useSettingsAction } from "../../../hooks/use-settings-action";
import { dashboardAtom, sessionAtom } from "../../../state/workspace";
import { CompletionSettings } from "./-completion-settings";
import { IncompleteFolder } from "./-incomplete-folder";
import { QbittorrentImport } from "./-qbittorrent-import";

export const route = defineRoute("/settings/downloads/")
  .config({ mode: "ssr" })
  .head(() => ({ meta: [{ title: "Download settings — Tofu" }] }))
  .page(() => {
    const live = useAtomValue(dashboardAtom);
    const session = useAtomValue(sessionAtom);
    if (session && !session.capabilities.administer) {
      return (
        <AccessRequired
          description={`Downloads and bandwidth are managed by ${session.server.name}'s administrators.`}
          title="Administration access required"
        />
      );
    }
    if (!(session && live?.host)) {
      return <SettingsSkeleton label="Loading download settings" />;
    }
    return (
      <DownloadSettings
        host={live.host}
        hostNative={session.capabilities.hostNative}
        owner={session.capabilities.owner}
        serverName={session.server.name}
        torrents={live.torrents}
      />
    );
  });

function DownloadSettings({
  host,
  owner,
  hostNative,
  serverName,
  torrents: library,
}: {
  host: HostState;
  owner: boolean;
  hostNative: boolean;
  serverName: string;
  torrents: LibraryTorrent[];
}) {
  const { busy, dispatchAction, error: serverError, saveSettings } = useSettingsAction();
  const optionsForm = useForm({
    initialInput: { moveFiles: false },
    schema: v.pick(settingsSchema, ["moveFiles"]),
  });
  const moveFilesField = useField(optionsForm, { path: ["moveFiles"] });
  const moveFiles = moveFilesField.input === true;
  const folder = useAutosaveField(
    settingsSchema.entries.downloadPath,
    host.settings.downloadPath,
    async (downloadPath) => {
      const settings = await saveSettings({ downloadPath, moveFiles });
      return settings.downloadPath;
    },
  );
  const download = useAutosaveField(
    bandwidthInputSchema,
    host.settings.downloadLimit === -1 ? "" : String(host.settings.downloadLimit / 1024),
    async (downloadLimit) => {
      const settings = await saveSettings({ downloadLimit });
      return settings.downloadLimit === -1 ? "" : String(settings.downloadLimit / 1024);
    },
  );
  const upload = useAutosaveField(
    bandwidthInputSchema,
    host.settings.uploadLimit === -1 ? "" : String(host.settings.uploadLimit / 1024),
    async (uploadLimit) => {
      const settings = await saveSettings({ uploadLimit });
      return settings.uploadLimit === -1 ? "" : String(settings.uploadLimit / 1024);
    },
  );
  const error = folder.error ?? download.error ?? upload.error ?? serverError;
  const torrents = library.filter((torrent) => torrent.destinationId === "default");
  const checking = torrents.find(
    (torrent) => torrent.status === "checking" || torrent.status === "moving",
  );
  return (
    <div aria-busy={busy} className="[&_[data-slot=field-set]>[data-slot=field-description]]:px-5">
      <SettingsGroup legend="Storage">
        <Field className={pathRowClass}>
          <FieldContent>
            <FieldLabel htmlFor="destination-path">Download folder</FieldLabel>
            <FieldDescription id="download-folder-description">
              {owner
                ? "The default folder for future additions. Automatically managed uncategorized torrents and the Downloads category follow folder changes. Other existing files stay in their current location unless you choose to move them. Folder and bandwidth changes apply when you leave the field or press Enter."
                : `Folders on ${serverName} are changed on ${serverName} itself.`}
            </FieldDescription>
          </FieldContent>
          <InputGroup>
            <InputGroupInput
              aria-describedby="download-folder-description"
              disabled={busy || !owner || (moveFiles && checking !== undefined)}
              readOnly={!owner}
              {...folder.field.props}
              aria-invalid={Boolean(folder.field.errors)}
              id="destination-path"
              onBlur={folder.onBlur}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.currentTarget.blur();
                }
              }}
              required
              value={folder.field.input ?? ""}
            />
            {Boolean(hostNative) && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  disabled={busy || (moveFiles && checking !== undefined)}
                  onClick={() =>
                    startTransition(() => dispatchAction({ moveFiles, type: "browse" }))
                  }
                  type="button"
                >
                  <FolderIcon />
                  Browse
                </InputGroupButton>
              </InputGroupAddon>
            )}
          </InputGroup>
        </Field>
        <IncompleteFolder disabled={busy || !owner} save={saveSettings} settings={host.settings} />
        {owner && torrents.length > 0 && (
          <SettingsRow
            description={
              <>
                {torrents.length} torrent{torrents.length === 1 ? "" : "s"} in Downloads. Enable
                this before choosing a new folder. Transfers stop during the move, then resume.
                Paused torrents remain paused.
              </>
            }
            htmlFor="move-files"
            label="Move files when changing folders"
          >
            <Switch
              checked={moveFiles}
              disabled={busy || checking !== undefined}
              id="move-files"
              onCheckedChange={moveFilesField.onChange}
            />
          </SettingsRow>
        )}
      </SettingsGroup>
      {checking !== undefined && (
        <Alert variant="destructive">
          <AlertDescription>
            {checking.name} is undergoing {checking.status === "checking" ? "verification" : "move"}
            . Wait for completion before moving its files.
          </AlertDescription>
        </Alert>
      )}
      {owner ? (
        <CompletionSettings
          disabled={busy}
          hostNative={hostNative}
          save={saveSettings}
          settings={host.settings}
        />
      ) : null}
      <SettingsGroup legend="Bandwidth">
        {(
          [
            ["download", "Download", download],
            ["upload", "Upload", upload],
          ] as const
        ).map(([kind, label, limit]) => (
          <SettingsRow
            description={`KiB/s · Empty means unlimited. 0 pauses ${kind} traffic.`}
            descriptionId={`${kind}-limit-description`}
            htmlFor={`limit-${kind}`}
            key={kind}
            label={`${label} limit`}
          >
            <Input
              aria-describedby={`${kind}-limit-description`}
              disabled={busy}
              {...limit.field.props}
              aria-invalid={Boolean(limit.field.errors)}
              id={`limit-${kind}`}
              min="0"
              onBlur={limit.onBlur}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.currentTarget.blur();
                }
              }}
              placeholder="Unlimited"
              step="1"
              type="number"
              value={limit.field.input ?? ""}
            />
          </SettingsRow>
        ))}
      </SettingsGroup>
      <SettingsGroup legend="Seeding">
        <Field className={rowClass} data-disabled={busy} orientation="horizontal">
          <FieldContent>
            <FieldTitle id="seeding-connections-label">Seeding connections</FieldTitle>
            <FieldDescription id="seeding-connections-description">
              Balanced connects to new peers at a reduced rate once a torrent is complete. Incoming
              only waits for peers to connect and may reduce sharing if your port is unreachable.
              Existing connections stay open. Downloads are unaffected.
            </FieldDescription>
          </FieldContent>
          <ToggleGroup
            aria-describedby="seeding-connections-description"
            aria-labelledby="seeding-connections-label"
            disabled={busy}
            id="seeding-connections"
            onValueChange={([seedingConnectionMode]) => {
              if (
                seedingConnectionMode === "balanced" ||
                seedingConnectionMode === "incoming-only"
              ) {
                startTransition(() =>
                  dispatchAction({ settings: { seedingConnectionMode }, type: "update" }),
                );
              }
            }}
            value={[host.settings.seedingConnectionMode]}
            variant="outline"
          >
            <ToggleGroupItem value="balanced">Balanced</ToggleGroupItem>
            <ToggleGroupItem value="incoming-only">Incoming only</ToggleGroupItem>
          </ToggleGroup>
        </Field>
      </SettingsGroup>
      <TransferSettings
        alternateActive={host.session.alternateSpeedActive}
        key={JSON.stringify([
          host.settings.queue,
          host.settings.seeding,
          host.settings.alternateSpeed,
        ])}
        settings={host.settings}
      />
      <TrackerSeeding save={saveSettings} settings={host.settings} />
      {owner ? <QbittorrentImport /> : null}
      {error !== null && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
