import { Form, getDeepError, useField, useForm } from "@formisch/react";
import { defineRoute } from "@teyik0/furin";
import { useAtomValue } from "jotai";
import { DownloadIcon, FilePlusIcon, FolderOpenIcon } from "lucide-react";
import { useState } from "react";
import * as v from "valibot";

import { rowClass, SettingsRow } from "../-settings-row";
import { torrentCreationSchema } from "../../../api/modules/torrents/model";
import { AccessRequired, SettingsSkeleton } from "../../../components/access-required";
import { Alert, AlertDescription, AlertTitle } from "../../../components/ui/alert";
import { Button } from "../../../components/ui/button";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "../../../components/ui/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "../../../components/ui/input-group";
import { Switch } from "../../../components/ui/switch";
import { Textarea } from "../../../components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../../../components/ui/toggle-group";
import { useAsyncAction } from "../../../hooks/use-async-action";
import { api } from "../../../lib/client";
import { sessionAtom } from "../../../state/workspace";

export const route = defineRoute("/options/create/")
  .config({ mode: "ssr" })
  .head(() => ({ meta: [{ title: "Create a torrent — Tofu" }] }))
  .page(() => {
    const session = useAtomValue(sessionAtom);
    if (!session) {
      return <SettingsSkeleton label="Loading torrent creation" />;
    }
    if (!session.capabilities.owner) {
      return (
        <AccessRequired
          description="Creating torrents reads files on the server computer and is available to its owner."
          title="Owner access required"
        />
      );
    }
    return <TorrentCreator hostNative={session.capabilities.hostNative} />;
  });

const pieceSizes = [
  ["auto", "Auto"],
  ["16384", "16 KiB"],
  ["65536", "64 KiB"],
  ["262144", "256 KiB"],
  ["1048576", "1 MiB"],
  ["4194304", "4 MiB"],
] as const;

function TorrentCreator({ hostNative }: { hostNative: boolean }) {
  const form = useForm({
    initialInput: {
      comment: "",
      path: "",
      pieceSize: "auto",
      privateTorrent: false,
      startSeeding: false,
      trackers: "",
    },
    schema: v.pipe(
      v.object({
        comment: torrentCreationSchema.entries.comment,
        path: v.pipe(v.string(), v.trim(), torrentCreationSchema.entries.path),
        pieceSize: torrentCreationSchema.entries.pieceSize,
        privateTorrent: torrentCreationSchema.entries.private,
        startSeeding: torrentCreationSchema.entries.startSeeding,
        trackers: v.pipe(
          v.string(),
          v.transform((value) =>
            value
              .split("\n")
              .map((url) => url.trim())
              .filter(Boolean),
          ),
          torrentCreationSchema.entries.trackers,
        ),
      }),
      v.transform(({ privateTorrent: isPrivate, ...input }) => ({ ...input, private: isPrivate })),
    ),
  });
  const pathField = useField(form, { path: ["path"] });
  const trackersField = useField(form, { path: ["trackers"] });
  const commentField = useField(form, { path: ["comment"] });
  const privateTorrentField = useField(form, { path: ["privateTorrent"] });
  const startSeedingField = useField(form, { path: ["startSeeding"] });
  const pieceSizeField = useField(form, { path: ["pieceSize"] });
  const [created, setCreated] = useState<File | null>(null);
  const { busy, error: serverError, action } = useAsyncAction("Unable to create the torrent");
  const error = serverError ?? getDeepError(form);
  return (
    <Form
      aria-busy={busy}
      of={form}
      onSubmit={(input) => {
        action(async () => {
          setCreated(null);
          const { data, error: failure } = await api["torrent-creation"].post(input);
          if (failure) {
            throw failure;
          }
          setCreated(data.torrent);
        });
      }}
    >
      <FieldSet disabled={busy}>
        <FieldLegend className="sr-only">Create a torrent</FieldLegend>
        <FieldDescription>
          Share an existing file or folder. Hashing reads the selected content and may take a while
          for large folders.
        </FieldDescription>
        <FieldGroup className="border-border gap-0 overflow-hidden rounded-[14px] border">
          <SettingsRow
            data-invalid={Boolean(pathField.errors)}
            description="Enter its full path on this computer. The torrent keeps the original file and folder names."
            descriptionId="torrent-source-description"
            htmlFor="torrent-source-path"
            label="Source file or folder"
            orientation={undefined}
          >
            <InputGroup>
              <InputGroupInput
                {...pathField.props}
                aria-describedby="torrent-source-description"
                aria-invalid={Boolean(pathField.errors)}
                id="torrent-source-path"
                maxLength={4096}
                onChange={(event) => pathField.onChange(event.target.value)}
                placeholder="/path/to/files"
                required
                value={pathField.input ?? ""}
              />
              {hostNative ? (
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    disabled={busy}
                    onClick={() =>
                      action(async () => {
                        const { data, error: failure } =
                          await api["torrent-creation"].source.post();
                        if (failure) {
                          throw failure;
                        }
                        if (data.path) {
                          pathField.onChange(data.path);
                        }
                      })
                    }
                    type="button"
                  >
                    <FolderOpenIcon data-icon="inline-start" />
                    Browse
                  </InputGroupButton>
                </InputGroupAddon>
              ) : null}
            </InputGroup>
          </SettingsRow>
          <SettingsRow
            data-invalid={Boolean(trackersField.errors)}
            description="One HTTP, HTTPS, UDP or WebSocket tracker URL per line. Private torrents require a tracker."
            descriptionId="torrent-trackers-description"
            htmlFor="torrent-creation-trackers"
            label="Trackers"
            orientation={undefined}
          >
            <Textarea
              {...trackersField.props}
              aria-describedby="torrent-trackers-description"
              aria-invalid={Boolean(trackersField.errors)}
              id="torrent-creation-trackers"
              onChange={(event) => trackersField.onChange(event.target.value)}
              rows={4}
              value={trackersField.input ?? ""}
            />
          </SettingsRow>
          <Field className={rowClass}>
            <FieldContent>
              <FieldLabel id="torrent-piece-size-label">Piece size</FieldLabel>
              <FieldDescription>
                Automatic chooses a size based on the amount of data.
              </FieldDescription>
            </FieldContent>
            <ToggleGroup
              aria-labelledby="torrent-piece-size-label"
              onValueChange={([value]) => {
                const size = pieceSizes.find(([option]) => option === value)?.[0];
                if (size) {
                  pieceSizeField.onChange(size);
                }
              }}
              value={[pieceSizeField.input ?? "auto"]}
              variant="outline"
            >
              {pieceSizes.map(([value, label]) => (
                <ToggleGroupItem key={value} value={value}>
                  {label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </Field>
          <Field className={rowClass} data-invalid={Boolean(commentField.errors)}>
            <FieldLabel htmlFor="torrent-creation-comment">Comment</FieldLabel>
            <Textarea
              {...commentField.props}
              aria-invalid={Boolean(commentField.errors)}
              id="torrent-creation-comment"
              maxLength={4096}
              onChange={(event) => commentField.onChange(event.target.value)}
              rows={2}
              value={commentField.input ?? ""}
            />
          </Field>
          {(
            [
              [
                "private",
                "Private torrent",
                "Use the configured trackers instead of DHT or peer exchange.",
                privateTorrentField,
              ],
              [
                "seed",
                "Start seeding",
                "Add the torrent to Tofu and verify the original files before sharing.",
                startSeedingField,
              ],
            ] as const
          ).map(([id, label, description, field]) => (
            <SettingsRow
              description={description}
              htmlFor={`torrent-creation-${id}`}
              key={id}
              label={label}
            >
              <Switch
                checked={field.input ?? false}
                id={`torrent-creation-${id}`}
                onCheckedChange={field.onChange}
              />
            </SettingsRow>
          ))}
        </FieldGroup>
      </FieldSet>
      <Button className="mt-6" disabled={busy} type="submit">
        <FilePlusIcon data-icon="inline-start" />
        {busy ? "Working…" : "Create torrent"}
      </Button>
      {created ? (
        <Alert
          className="border-border mt-6 flex flex-col gap-4 p-5 sm:flex-row sm:items-center"
          role="status"
        >
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <AlertTitle>Torrent created</AlertTitle>
            <AlertDescription className="break-words">{created.name}</AlertDescription>
          </div>
          <Button
            className="shrink-0 self-start sm:self-center"
            onClick={() => {
              const url = URL.createObjectURL(created);
              const link = document.createElement("a");
              link.href = url;
              link.download = created.name;
              link.click();
              setTimeout(() => URL.revokeObjectURL(url), 30_000);
            }}
            type="button"
          >
            <DownloadIcon data-icon="inline-start" />
            Save .torrent
          </Button>
        </Alert>
      ) : null}
      {error ? (
        <Alert className="mt-4" variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
    </Form>
  );
}
