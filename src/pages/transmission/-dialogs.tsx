"use no memo";

import { Form, getDeepError, getInput, useField, useForm } from "@formisch/react";
import { LoaderCircleIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import type {
  TransmissionSession,
  TransmissionTorrent,
} from "../../api/modules/transmission/model";
import {
  transmissionAddSchema,
  transmissionLimitsSchema,
  transmissionRemoveSchema,
} from "../../api/modules/transmission/model";
import { Alert, AlertDescription } from "../../components/ui/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../components/ui/dialog";
import { Field, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "../../components/ui/field";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import { api } from "../../lib/client";
import { errorMessage } from "../../lib/errors";

export function AddTorrentDialog({
  close,
  owner,
  refresh,
  serverId,
  session,
}: {
  close: () => void;
  owner: boolean;
  refresh: () => Promise<void>;
  serverId: string;
  session: TransmissionSession;
}) {
  const [error, setError] = useState<string | null>(null);
  const form = useForm({
    initialInput: { downloadDir: "", paused: false, source: "" },
    schema: transmissionAddSchema,
  });
  const source = useField(form, { path: ["source"] });
  const downloadDir = useField(form, { path: ["downloadDir"] });
  const paused = useField(form, { path: ["paused"] });
  const failure = getDeepError(form) ?? error;
  const submit = async () => {
    setError(null);
    const input = getInput(form);
    const { error: rejected } = await api.transmission.servers({ id: serverId }).torrents.post({
      downloadDir: input.downloadDir?.trim() || undefined,
      paused: input.paused === true,
      source: (input.source ?? "").trim(),
    });
    if (rejected) {
      setError(errorMessage(rejected, "Unable to add this torrent"));
      return;
    }
    await refresh();
    close();
  };
  return (
    <Dialog onOpenChange={(open) => !open && close()} open>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add a torrent</DialogTitle>
          <DialogDescription>
            Sent to Transmission with its own metadata. Nothing is added to this Tofu server.
          </DialogDescription>
        </DialogHeader>
        <Form of={form} onSubmit={submit}>
          {failure === null ? null : (
            <Alert variant="destructive">
              <AlertDescription>{failure}</AlertDescription>
            </Alert>
          )}
          <FieldGroup>
            <Field data-invalid={Boolean(source.errors)}>
              <FieldLabel htmlFor="transmission-source">Magnet link or torrent URL</FieldLabel>
              <Textarea
                {...source.props}
                aria-invalid={Boolean(source.errors)}
                id="transmission-source"
                onChange={(event) => source.onChange(event.target.value)}
                placeholder="magnet:?xt=urn:btih:… or https://…/file.torrent"
                rows={3}
                value={source.input ?? ""}
              />
            </Field>
            {owner ? (
              <Field>
                <FieldLabel htmlFor="transmission-download-dir">
                  Download folder (optional)
                </FieldLabel>
                <Input
                  {...downloadDir.props}
                  id="transmission-download-dir"
                  onChange={(event) => downloadDir.onChange(event.target.value)}
                  placeholder={session.downloadDir}
                  value={downloadDir.input ?? ""}
                />
              </Field>
            ) : null}
            <Field orientation="horizontal">
              <Checkbox
                checked={paused.input === true}
                id="transmission-paused"
                onCheckedChange={(value) => paused.onChange(value === true)}
              />
              <FieldLabel htmlFor="transmission-paused">Add paused</FieldLabel>
            </Field>
          </FieldGroup>
          <DialogFooter className="mt-6">
            <Button disabled={form.isSubmitting} onClick={close} type="button" variant="ghost">
              Cancel
            </Button>
            <Button disabled={form.isSubmitting} type="submit">
              {form.isSubmitting ? (
                <LoaderCircleIcon className="animate-spin" data-icon="inline-start" />
              ) : null}
              {form.isSubmitting ? "Adding…" : "Add torrent"}
            </Button>
          </DialogFooter>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

function limitValue(value: string) {
  return value === "" ? undefined : Number(value);
}

export function LimitsDialog({
  close,
  refresh,
  serverId,
  session,
}: {
  close: () => void;
  refresh: () => Promise<void>;
  serverId: string;
  session: TransmissionSession;
}) {
  const [error, setError] = useState<string | null>(null);
  const form = useForm({
    initialInput: {
      altSpeedEnabled: session.altSpeedEnabled,
      downloadLimit: session.downloadLimit,
      downloadLimited: session.downloadLimited,
      idleSeedingLimit: session.idleSeedingLimit,
      idleSeedingLimitEnabled: session.idleSeedingLimitEnabled,
      peerLimitGlobal: session.peerLimitGlobal,
      peerLimitPerTorrent: session.peerLimitPerTorrent,
      seedRatioLimit: session.seedRatioLimit,
      seedRatioLimited: session.seedRatioLimited,
      uploadLimit: session.uploadLimit,
      uploadLimited: session.uploadLimited,
    },
    schema: transmissionLimitsSchema,
  });
  const downloadLimited = useField(form, { path: ["downloadLimited"] });
  const downloadLimit = useField(form, { path: ["downloadLimit"] });
  const uploadLimited = useField(form, { path: ["uploadLimited"] });
  const uploadLimit = useField(form, { path: ["uploadLimit"] });
  const altSpeedEnabled = useField(form, { path: ["altSpeedEnabled"] });
  const peerLimitGlobal = useField(form, { path: ["peerLimitGlobal"] });
  const peerLimitPerTorrent = useField(form, { path: ["peerLimitPerTorrent"] });
  const seedRatioLimited = useField(form, { path: ["seedRatioLimited"] });
  const seedRatioLimit = useField(form, { path: ["seedRatioLimit"] });
  const idleSeedingLimitEnabled = useField(form, { path: ["idleSeedingLimitEnabled"] });
  const idleSeedingLimit = useField(form, { path: ["idleSeedingLimit"] });
  const failure = getDeepError(form) ?? error;
  const submit = async () => {
    setError(null);
    const input = getInput(form);
    const { error: rejected } = await api.transmission.servers({ id: serverId }).limits.put({
      altSpeedEnabled: input.altSpeedEnabled,
      downloadLimit: input.downloadLimit,
      downloadLimited: input.downloadLimited,
      idleSeedingLimit: input.idleSeedingLimit,
      idleSeedingLimitEnabled: input.idleSeedingLimitEnabled,
      peerLimitGlobal: input.peerLimitGlobal,
      peerLimitPerTorrent: input.peerLimitPerTorrent,
      seedRatioLimit: input.seedRatioLimit,
      seedRatioLimited: input.seedRatioLimited,
      uploadLimit: input.uploadLimit,
      uploadLimited: input.uploadLimited,
    });
    if (rejected) {
      setError(errorMessage(rejected, "Unable to update the transfer limits"));
      return;
    }
    await refresh();
    close();
  };
  return (
    <Dialog onOpenChange={(open) => !open && close()} open>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Transfer limits</DialogTitle>
          <DialogDescription>
            Applied to the whole Transmission session. Speeds use KiB/s.
          </DialogDescription>
        </DialogHeader>
        <Form of={form} onSubmit={submit}>
          {failure === null ? null : (
            <Alert variant="destructive">
              <AlertDescription>{failure}</AlertDescription>
            </Alert>
          )}
          <FieldSet>
            <FieldLegend variant="label">Speed</FieldLegend>
            <FieldGroup>
              <Field orientation="horizontal">
                <Checkbox
                  checked={downloadLimited.input === true}
                  id="transmission-download-limited"
                  onCheckedChange={(value) => downloadLimited.onChange(value === true)}
                />
                <FieldLabel htmlFor="transmission-download-limited">
                  Limit the download speed
                </FieldLabel>
                <Input
                  aria-label="Download limit in KiB/s"
                  className="w-28"
                  disabled={downloadLimited.input !== true}
                  min={0}
                  onChange={(event) => downloadLimit.onChange(limitValue(event.target.value))}
                  type="number"
                  value={downloadLimit.input ?? ""}
                />
              </Field>
              <Field orientation="horizontal">
                <Checkbox
                  checked={uploadLimited.input === true}
                  id="transmission-upload-limited"
                  onCheckedChange={(value) => uploadLimited.onChange(value === true)}
                />
                <FieldLabel htmlFor="transmission-upload-limited">
                  Limit the upload speed
                </FieldLabel>
                <Input
                  aria-label="Upload limit in KiB/s"
                  className="w-28"
                  disabled={uploadLimited.input !== true}
                  min={0}
                  onChange={(event) => uploadLimit.onChange(limitValue(event.target.value))}
                  type="number"
                  value={uploadLimit.input ?? ""}
                />
              </Field>
              <Field orientation="horizontal">
                <Checkbox
                  checked={altSpeedEnabled.input === true}
                  id="transmission-alt-speed"
                  onCheckedChange={(value) => altSpeedEnabled.onChange(value === true)}
                />
                <FieldLabel htmlFor="transmission-alt-speed">
                  Use the alternative speed limits
                </FieldLabel>
              </Field>
            </FieldGroup>
          </FieldSet>
          <FieldSet>
            <FieldLegend variant="label">Peers</FieldLegend>
            <FieldGroup>
              <Field orientation="horizontal">
                <FieldLabel htmlFor="transmission-peers-global">Maximum peers overall</FieldLabel>
                <Input
                  className="w-28"
                  id="transmission-peers-global"
                  min={1}
                  onChange={(event) => peerLimitGlobal.onChange(limitValue(event.target.value))}
                  type="number"
                  value={peerLimitGlobal.input ?? ""}
                />
              </Field>
              <Field orientation="horizontal">
                <FieldLabel htmlFor="transmission-peers-torrent">
                  Maximum peers per torrent
                </FieldLabel>
                <Input
                  className="w-28"
                  id="transmission-peers-torrent"
                  min={1}
                  onChange={(event) => peerLimitPerTorrent.onChange(limitValue(event.target.value))}
                  type="number"
                  value={peerLimitPerTorrent.input ?? ""}
                />
              </Field>
            </FieldGroup>
          </FieldSet>
          <FieldSet>
            <FieldLegend variant="label">Seeding</FieldLegend>
            <FieldGroup>
              <Field orientation="horizontal">
                <Checkbox
                  checked={seedRatioLimited.input === true}
                  id="transmission-seed-ratio-limited"
                  onCheckedChange={(value) => seedRatioLimited.onChange(value === true)}
                />
                <FieldLabel htmlFor="transmission-seed-ratio-limited">
                  Stop at a share ratio of
                </FieldLabel>
                <Input
                  aria-label="Share ratio"
                  className="w-24"
                  disabled={seedRatioLimited.input !== true}
                  min={0}
                  onChange={(event) => seedRatioLimit.onChange(limitValue(event.target.value))}
                  step="0.01"
                  type="number"
                  value={seedRatioLimit.input ?? ""}
                />
              </Field>
              <Field orientation="horizontal">
                <Checkbox
                  checked={idleSeedingLimitEnabled.input === true}
                  id="transmission-idle-limited"
                  onCheckedChange={(value) => idleSeedingLimitEnabled.onChange(value === true)}
                />
                <FieldLabel htmlFor="transmission-idle-limited">
                  Stop seeding after this idle time
                </FieldLabel>
                <Input
                  aria-label="Idle minutes before stopping"
                  className="w-24"
                  disabled={idleSeedingLimitEnabled.input !== true}
                  min={0}
                  onChange={(event) => idleSeedingLimit.onChange(limitValue(event.target.value))}
                  type="number"
                  value={idleSeedingLimit.input ?? ""}
                />
                <span className="text-muted-foreground text-xs">minutes</span>
              </Field>
            </FieldGroup>
          </FieldSet>
          <DialogFooter className="mt-6">
            <Button disabled={form.isSubmitting} onClick={close} type="button" variant="ghost">
              Cancel
            </Button>
            <Button disabled={form.isSubmitting} type="submit">
              {form.isSubmitting ? (
                <LoaderCircleIcon className="animate-spin" data-icon="inline-start" />
              ) : null}
              {form.isSubmitting ? "Applying…" : "Apply limits"}
            </Button>
          </DialogFooter>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

export function RemoveTorrentDialog({
  canDeleteFiles,
  close,
  refresh,
  serverId,
  torrent,
}: {
  canDeleteFiles: boolean;
  close: () => void;
  refresh: () => Promise<void>;
  serverId: string;
  torrent: TransmissionTorrent;
}) {
  const [error, setError] = useState<string | null>(null);
  const form = useForm({
    initialInput: { deleteLocalData: false, ids: [torrent.id] },
    schema: transmissionRemoveSchema,
  });
  const deleteLocalData = useField(form, { path: ["deleteLocalData"] });
  const failure = getDeepError(form) ?? error;
  const remove = async () => {
    setError(null);
    const { error: rejected } = await api.transmission.servers({ id: serverId }).torrents.delete({
      deleteLocalData: canDeleteFiles && deleteLocalData.input === true,
      ids: [torrent.id],
    });
    if (rejected) {
      setError(errorMessage(rejected, "Unable to remove this torrent"));
      return;
    }
    await refresh();
    close();
  };
  return (
    <AlertDialog onOpenChange={(open) => !open && close()} open>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {torrent.name || "this torrent"}?</AlertDialogTitle>
          <AlertDialogDescription>
            This removes the torrent from Transmission.{" "}
            {canDeleteFiles
              ? "Downloaded files handled by Transmission are kept unless you delete them here."
              : "Downloaded files handled by Transmission are kept."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <Form of={form} onSubmit={remove}>
          {failure === null ? null : (
            <Alert variant="destructive">
              <AlertDescription>{failure}</AlertDescription>
            </Alert>
          )}
          {canDeleteFiles ? (
            <Field orientation="horizontal">
              <Checkbox
                checked={deleteLocalData.input === true}
                id="transmission-delete-data"
                onCheckedChange={(value) => deleteLocalData.onChange(value === true)}
              />
              <FieldLabel htmlFor="transmission-delete-data">
                Also delete the downloaded files on the Transmission host
              </FieldLabel>
            </Field>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={form.isSubmitting}>Cancel</AlertDialogCancel>
            <Button disabled={form.isSubmitting} type="submit" variant="destructive">
              {form.isSubmitting ? (
                <LoaderCircleIcon className="animate-spin" data-icon="inline-start" />
              ) : (
                <Trash2Icon data-icon="inline-start" />
              )}
              {form.isSubmitting ? "Removing…" : "Remove torrent"}
            </Button>
          </AlertDialogFooter>
        </Form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
