import { Field as FormField, Form, getDeepError, reset, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import { useCallback, useMemo } from "react";
import * as v from "valibot";

import { torrentOptionsSchema, torrentSeedingSchema } from "../../api/modules/torrents/model";
import type { DetailActionsProps } from "../../hooks/use-detail-actions";
import { api } from "../../lib/client";
import { OptionSelect } from "../option-select";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "../ui/field";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";

const limitInput = v.pipe(
  v.string(),
  v.check(
    (value) => value.trim() === "" || Number(value) >= 0,
    "Enter a nonnegative limit or leave empty for unlimited",
  ),
  v.transform((value) => (value.trim() === "" ? -1 : Math.round(Number(value) * 1024))),
);
const seedInput = v.pipe(
  v.string(),
  v.transform((value) => (value === "" ? null : Number(value))),
);

export function DetailTransferControls({
  torrent,
  busy,
  act,
}: Pick<DetailActionsProps, "torrent" | "busy" | "act">) {
  const bandwidth = useMemo(
    () => ({
      downloadLimit: torrent.downloadLimit === -1 ? "" : String(torrent.downloadLimit / 1024),
      uploadLimit: torrent.uploadLimit === -1 ? "" : String(torrent.uploadLimit / 1024),
    }),
    [torrent.downloadLimit, torrent.uploadLimit],
  );
  const bandwidthForm = useForm({
    initialInput: bandwidth,
    schema: v.object({
      downloadLimit: v.pipe(limitInput, torrentOptionsSchema.entries.downloadLimit.wrapped),
      uploadLimit: v.pipe(limitInput, torrentOptionsSchema.entries.uploadLimit.wrapped),
    }),
  });
  // Hidden ref host: the stable ref re-attaches exactly when the torrent limits change and resets
  // the form to the fresh initial input. The element guard skips the detach-only call React makes
  // for cleanup-less refs.
  const resetBandwidthLimits = useCallback(
    (element: HTMLElement | null) => {
      if (element) {
        reset(bandwidthForm, { initialInput: bandwidth });
      }
    },
    [bandwidthForm, bandwidth],
  );
  const seedingForm = useForm({
    initialInput: {
      inactiveMinutes:
        torrent.seeding.inactiveMinutes === null ? "" : String(torrent.seeding.inactiveMinutes),
      minutes: torrent.seeding.minutes === null ? "" : String(torrent.seeding.minutes),
      ratio: torrent.seeding.ratio === null ? "" : String(torrent.seeding.ratio),
    },
    schema: v.object({
      inactiveMinutes: v.pipe(seedInput, torrentSeedingSchema.entries.inactiveMinutes),
      minutes: v.pipe(seedInput, torrentSeedingSchema.entries.minutes),
      ratio: v.pipe(seedInput, torrentSeedingSchema.entries.ratio),
    }),
  });
  const endpoint = api.torrents({ id: torrent.id });
  const options = useMutation(endpoint.options.patch);
  const queue = useMutation(endpoint.queue.post);
  return (
    <section className="py-1">
      <h3 className="text-[12.5px] font-[650]">
        Transfer controls · queue #{torrent.queuePosition + 1}
      </h3>
      <span aria-hidden="true" className="hidden" ref={resetBandwidthLimits} />
      <FieldSet className="mt-4" disabled={busy}>
        <FieldLegend className="sr-only">Queue controls</FieldLegend>
        <FieldGroup>
          <Field orientation="horizontal">
            <FieldContent>
              <FieldLabel htmlFor={`force-${torrent.id}`}>Force start</FieldLabel>
              <FieldDescription>
                Bypass the queue and seeding limits. Storage errors still prevent transfer.
              </FieldDescription>
            </FieldContent>
            <Switch
              checked={torrent.forceStart}
              id={`force-${torrent.id}`}
              onCheckedChange={(forceStart) => {
                void act(torrent.id, () => options.mutateAsync({ forceStart }));
              }}
            />
          </Field>
          <Field>
            <FieldDescription>
              Queue position applies across all threads on this server.
            </FieldDescription>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  ["top", "First"],
                  ["up", "Earlier"],
                  ["down", "Later"],
                  ["bottom", "Last"],
                ] as const
              ).map(([position, label]) => (
                <Button
                  disabled={busy}
                  key={position}
                  onClick={() => void act(torrent.id, () => queue.mutateAsync({ position }))}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {label}
                </Button>
              ))}
            </div>
          </Field>
        </FieldGroup>
      </FieldSet>
      <Form
        className="mt-4"
        of={bandwidthForm}
        onSubmit={async (input) => {
          await act(torrent.id, () => options.mutateAsync(input));
        }}
      >
        <FieldSet disabled={busy}>
          <FieldLegend>Torrent bandwidth and pieces</FieldLegend>
          <FieldDescription>
            Limits are in KiB/s. Empty means unlimited for this torrent; server limits still apply.
            Zero stops traffic for this torrent.
          </FieldDescription>
          <FieldGroup>
            {(
              [
                ["downloadLimit", "Download limit"],
                ["uploadLimit", "Upload limit"],
              ] as const
            ).map(([name, label]) => (
              <Field key={name} orientation="horizontal">
                <FieldLabel htmlFor={`${name}-${torrent.id}`}>{label}</FieldLabel>
                <FormField of={bandwidthForm} path={[name]}>
                  {(field) => (
                    <Input
                      {...field.props}
                      aria-invalid={Boolean(field.errors)}
                      id={`${name}-${torrent.id}`}
                      min={0}
                      name={name}
                      placeholder="Unlimited"
                      step="any"
                      type="number"
                      value={field.input ?? ""}
                    />
                  )}
                </FormField>
              </Field>
            ))}
            <Button
              className="self-start"
              disabled={busy}
              size="sm"
              type="submit"
              variant="outline"
            >
              Save torrent limits
            </Button>
            <Field>
              <FieldLabel htmlFor={`strategy-${torrent.id}`}>Piece selection</FieldLabel>
              <OptionSelect
                disabled={busy}
                id={`strategy-${torrent.id}`}
                onValueChange={(strategy) => {
                  void act(torrent.id, () => options.mutateAsync({ strategy }));
                }}
                options={[
                  { label: "Sequential", value: "sequential" },
                  { label: "Rarest first", value: "rarest" },
                ]}
                value={torrent.strategy}
              />
            </Field>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor={`first-last-${torrent.id}`}>
                  Prioritize first and last pieces
                </FieldLabel>
                <FieldDescription>
                  Download the ends of selected files first. Skipped files remain skipped.
                </FieldDescription>
              </FieldContent>
              <Switch
                checked={torrent.firstLastPriority}
                id={`first-last-${torrent.id}`}
                onCheckedChange={(firstLastPriority) => {
                  void act(torrent.id, () => options.mutateAsync({ firstLastPriority }));
                }}
              />
            </Field>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor={`superseed-${torrent.id}`}>Super seeding</FieldLabel>
                <FieldDescription>
                  Offer pieces selectively until peers redistribute them. Every torrent piece must
                  be verified. Switching this mode reconnects existing peers.
                </FieldDescription>
              </FieldContent>
              <Switch
                checked={torrent.superSeeding}
                disabled={
                  busy ||
                  (!torrent.superSeeding &&
                    (torrent.pieces === 0 || torrent.verifiedPieces !== torrent.pieces))
                }
                id={`superseed-${torrent.id}`}
                onCheckedChange={(superSeeding) => {
                  void act(torrent.id, () => options.mutateAsync({ superSeeding }));
                }}
              />
            </Field>
          </FieldGroup>
        </FieldSet>
        {getDeepError(bandwidthForm) ? (
          <Alert variant="destructive">
            <AlertDescription>{getDeepError(bandwidthForm)}</AlertDescription>
          </Alert>
        ) : null}
      </Form>
      <Form
        className="mt-4"
        of={seedingForm}
        onSubmit={async (input) => {
          await act(torrent.id, () => options.mutateAsync({ seeding: input }));
        }}
      >
        <FieldSet disabled={busy}>
          <FieldLegend>Seeding limits</FieldLegend>
          <FieldDescription>
            Empty inherits the server's limit. -1 means unlimited. Any reached limit pauses this
            torrent and keeps its files.
          </FieldDescription>
          {torrent.seedLimitReached ? (
            <FieldDescription>
              Stopped by the{" "}
              {torrent.seedLimitReached === "time"
                ? "seeding time"
                : torrent.seedLimitReached === "inactive"
                  ? "inactivity"
                  : "share ratio"}{" "}
              limit.
            </FieldDescription>
          ) : null}
          <FieldGroup>
            {(
              [
                ["ratio", "Share ratio", 0.01],
                ["minutes", "Seeding time (minutes)", 0.1],
                ["inactiveMinutes", "Inactive seeding time (minutes)", 0.1],
              ] as const
            ).map(([name, label, step]) => (
              <Field key={name} orientation="horizontal">
                <FieldLabel htmlFor={`torrent-${name}-${torrent.id}`}>{label}</FieldLabel>
                <FormField of={seedingForm} path={[name]}>
                  {(field) => (
                    <Input
                      {...field.props}
                      aria-invalid={Boolean(field.errors)}
                      id={`torrent-${name}-${torrent.id}`}
                      min={-1}
                      name={name}
                      placeholder="Inherit"
                      step={step}
                      type="number"
                      value={field.input ?? ""}
                    />
                  )}
                </FormField>
              </Field>
            ))}
            <Button
              className="self-start"
              disabled={busy}
              size="sm"
              type="submit"
              variant="outline"
            >
              Save seeding limits
            </Button>
          </FieldGroup>
        </FieldSet>
        {getDeepError(seedingForm) ? (
          <Alert variant="destructive">
            <AlertDescription>{getDeepError(seedingForm)}</AlertDescription>
          </Alert>
        ) : null}
      </Form>
    </section>
  );
}
