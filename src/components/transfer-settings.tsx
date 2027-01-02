"use no memo";

import { Field as FormField, Form, getDeepError, useField, useForm } from "@formisch/react";
import { CheckIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { startTransition } from "react";
import * as v from "valibot";

import type { Settings } from "../api/modules/torrents/helpers/settings-model";
import {
  alternateSpeedSchema,
  queueSchema,
  seedingLimitsSchema,
} from "../api/modules/torrents/helpers/settings-model";
import { useAsyncAction } from "../hooks/use-async-action";
import { useSettingsAction } from "../hooks/use-settings-action";
import { OptionSelect } from "./option-select";
import { useSeedingConfirmation } from "./seeding-confirmation";
import { Alert, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "./ui/field";
import { Input } from "./ui/input";
import { Switch } from "./ui/switch";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group";

const rowClassName =
  "border-border items-center gap-6 px-5 py-[22px] not-first:border-t has-[>[data-slot=field-content]]:items-center max-[760px]:flex-wrap max-[760px]:gap-4 max-[760px]:px-4 max-[760px]:py-[18px] [&_[data-slot=field-content]]:min-w-0 [&_[data-slot=field-content]]:gap-2 max-[760px]:[&_[data-slot=field-content]]:basis-full [&>input]:w-[150px] [&>input]:shrink-0";

const schema = v.object({
  alternateDownload: v.pipe(
    v.string(),
    v.nonEmpty("Enter a speed limit"),
    v.toNumber(),
    v.minValue(-1),
    v.transform((value) => (value < 0 ? -1 : Math.round(value * 1024))),
    alternateSpeedSchema.entries.downloadLimit,
  ),
  alternateEnabled: v.boolean(),
  alternateUpload: v.pipe(
    v.string(),
    v.nonEmpty("Enter a speed limit"),
    v.toNumber(),
    v.minValue(-1),
    v.transform((value) => (value < 0 ? -1 : Math.round(value * 1024))),
    alternateSpeedSchema.entries.uploadLimit,
  ),
  days: alternateSpeedSchema.entries.days,
  end: alternateSpeedSchema.entries.end,
  inactiveMinutes: v.pipe(
    v.string(),
    v.nonEmpty("Enter a seeding limit"),
    v.toNumber(),
    seedingLimitsSchema.entries.inactiveMinutes,
  ),
  maxActive: v.pipe(
    v.string(),
    v.nonEmpty("Enter a queue limit"),
    v.toNumber(),
    queueSchema.entries.maxActive,
  ),
  maxDownloads: v.pipe(
    v.string(),
    v.nonEmpty("Enter a queue limit"),
    v.toNumber(),
    queueSchema.entries.maxDownloads,
  ),
  maxSeeds: v.pipe(
    v.string(),
    v.nonEmpty("Enter a queue limit"),
    v.toNumber(),
    queueSchema.entries.maxSeeds,
  ),
  minutes: v.pipe(
    v.string(),
    v.nonEmpty("Enter a seeding limit"),
    v.toNumber(),
    seedingLimitsSchema.entries.minutes,
  ),
  queueEnabled: v.boolean(),
  ratio: v.pipe(
    v.string(),
    v.nonEmpty("Enter a seeding limit"),
    v.toNumber(),
    seedingLimitsSchema.entries.ratio,
  ),
  scheduleEnabled: v.boolean(),
  seedingAction: seedingLimitsSchema.entries.action.wrapped,
  start: alternateSpeedSchema.entries.start,
});
type Values = v.InferInput<typeof schema>;

/** Drafts stay local until saved; live transfer telemetry does not reset an edited form. */
export function TransferSettings({
  settings,
  alternateActive,
}: {
  settings: Settings;
  alternateActive: boolean;
}) {
  const { busy: saving, dispatchAction, error: serverError } = useSettingsAction();
  const confirmation = useAsyncAction("Unable to update settings");
  const { confirmation: seedingConfirmation, confirmSeeding } = useSeedingConfirmation();
  const busy = saving || confirmation.busy;
  const form = useForm({
    initialInput: {
      alternateDownload: String(
        settings.alternateSpeed.downloadLimit < 0
          ? -1
          : settings.alternateSpeed.downloadLimit / 1024,
      ),
      alternateEnabled: settings.alternateSpeed.enabled,
      alternateUpload: String(
        settings.alternateSpeed.uploadLimit < 0 ? -1 : settings.alternateSpeed.uploadLimit / 1024,
      ),
      days: settings.alternateSpeed.days,
      end: settings.alternateSpeed.end,
      inactiveMinutes: String(settings.seeding.inactiveMinutes),
      maxActive: String(settings.queue.maxActive),
      maxDownloads: String(settings.queue.maxDownloads),
      maxSeeds: String(settings.queue.maxSeeds),
      minutes: String(settings.seeding.minutes),
      queueEnabled: settings.queue.enabled,
      ratio: String(settings.seeding.ratio),
      scheduleEnabled: settings.alternateSpeed.scheduleEnabled,
      seedingAction: settings.seeding.action,
      start: settings.alternateSpeed.start,
    },
    schema,
  });
  const switchRow = (
    name: "queueEnabled" | "alternateEnabled" | "scheduleEnabled",
    id: string,
    label: string,
    description?: string,
  ) => (
    <Field className={rowClassName} orientation="horizontal">
      {description ? (
        <FieldContent>
          <FieldLabel htmlFor={id}>{label}</FieldLabel>
          <FieldDescription>{description}</FieldDescription>
        </FieldContent>
      ) : (
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
      )}
      <FormField of={form} path={[name]}>
        {(field) => (
          <Switch
            checked={field.input ?? false}
            id={id}
            name={name}
            onCheckedChange={field.onChange}
          />
        )}
      </FormField>
    </Field>
  );
  const inputRows = (
    rows: readonly (readonly [
      { [K in keyof Values]: Values[K] extends string ? K : never }[keyof Values],
      string,
      string,
      ComponentProps<typeof Input>,
    ])[],
  ) =>
    rows.map(([name, label, id, props]) => (
      <Field className={rowClassName} key={name} orientation="horizontal">
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        <FormField of={form} path={[name]}>
          {(field) => (
            <Input
              {...field.props}
              {...props}
              aria-invalid={props.type === "number" ? Boolean(field.errors) : undefined}
              id={id}
              name={name}
              required
              value={field.input ?? ""}
            />
          )}
        </FormField>
      </Field>
    ));
  const daysField = useField(form, { path: ["days"] });
  const actionField = useField(form, { path: ["seedingAction"] });
  const error = confirmation.error ?? serverError ?? getDeepError(form);
  return (
    <Form
      className="flex flex-col gap-6"
      of={form}
      onSubmit={async (input) => {
        const seeding = {
          action: input.seedingAction,
          inactiveMinutes: input.inactiveMinutes,
          minutes: input.minutes,
          ratio: input.ratio,
        };
        await confirmation.run(async () => {
          if (!(await confirmSeeding({ change: "settings", seeding }))) {
            return;
          }
          startTransition(() =>
            dispatchAction({
              settings: {
                alternateSpeed: {
                  days: input.days,
                  downloadLimit: input.alternateDownload,
                  enabled: input.alternateEnabled,
                  end: input.end,
                  scheduleEnabled: input.scheduleEnabled,
                  start: input.start,
                  uploadLimit: input.alternateUpload,
                },
                queue: {
                  enabled: input.queueEnabled,
                  maxActive: input.maxActive,
                  maxDownloads: input.maxDownloads,
                  maxSeeds: input.maxSeeds,
                },
                seeding,
              },
              type: "update",
            }),
          );
        });
      }}
    >
      {seedingConfirmation}
      <FieldSet disabled={busy}>
        <FieldLegend>Transfer queue</FieldLegend>
        <FieldDescription>
          Limit simultaneous transfers. -1 means unlimited; 0 leaves that group queued. Forced
          starts bypass queue and seeding limits.
        </FieldDescription>
        <FieldGroup className="border-border gap-0 overflow-hidden rounded-[14px] border">
          {switchRow("queueEnabled", "queue-enabled", "Enable queue")}
          {inputRows(
            (
              [
                ["maxDownloads", "Active downloads"],
                ["maxSeeds", "Active seeds"],
                ["maxActive", "Total active torrents"],
              ] as const
            ).map(
              ([name, label]) =>
                [
                  name,
                  label,
                  `queue-${name}`,
                  { max: 10_000, min: -1, step: 1, type: "number" },
                ] as const,
            ),
          )}
        </FieldGroup>
      </FieldSet>
      <FieldSet disabled={busy}>
        <FieldLegend>Seeding limits</FieldLegend>
        <FieldDescription>
          Act on completed torrents when any limit is reached. Files are always kept. -1 disables a
          limit. A torrent, then its tracker, then its tab can override these defaults.
        </FieldDescription>
        <FieldGroup className="border-border gap-0 overflow-hidden rounded-[14px] border">
          {inputRows(
            (
              [
                ["ratio", "Share ratio", 0.01],
                ["minutes", "Seeding time (minutes)", 0.1],
                ["inactiveMinutes", "Inactive seeding time (minutes)", 0.1],
              ] as const
            ).map(
              ([name, label, step]) =>
                [name, label, `seed-${name}`, { min: -1, step, type: "number" }] as const,
            ),
          )}
          <Field className={rowClassName} orientation="horizontal">
            <FieldLabel htmlFor="seed-action">At the limit</FieldLabel>
            <OptionSelect
              className="w-[290px] max-w-full"
              disabled={busy}
              id="seed-action"
              onValueChange={actionField.onChange}
              options={[
                { label: "Pause", value: "pause" },
                { label: "Remove from the list, keep the files", value: "remove" },
              ]}
              value={actionField.input ?? "pause"}
            />
          </Field>
        </FieldGroup>
      </FieldSet>
      <FieldSet disabled={busy}>
        <FieldLegend>Alternative speed limits</FieldLegend>
        <FieldDescription>
          {alternateActive ? "Alternative limits are active." : "Normal limits are active."} Rates
          are in KiB/s. -1 means unlimited; 0 stops traffic.
        </FieldDescription>
        <FieldGroup className="border-border gap-0 overflow-hidden rounded-[14px] border">
          {switchRow(
            "alternateEnabled",
            "alternate-enabled",
            "Keep alternative limits on",
            "Overrides the schedule until switched off and saved.",
          )}
          {inputRows([
            [
              "alternateDownload",
              "Download limit",
              "alternateDownload",
              { min: -1, step: "any", type: "number" },
            ],
            [
              "alternateUpload",
              "Upload limit",
              "alternateUpload",
              { min: -1, step: "any", type: "number" },
            ],
          ])}
          {switchRow(
            "scheduleEnabled",
            "schedule-enabled",
            "Use a weekly schedule",
            "Apply alternative limits on the selected days and times.",
          )}
          <Field className={rowClassName}>
            <FieldContent>
              <FieldLabel id="schedule-days-label">Days of the week</FieldLabel>
              <FieldDescription id="schedule-days-description">
                Times use the server computer's time zone. An overnight window belongs to its
                starting day. Equal start and end times cover the entire selected day.
              </FieldDescription>
            </FieldContent>
            <ToggleGroup
              aria-describedby="schedule-days-description"
              aria-labelledby="schedule-days-label"
              className="[&_[data-slot=toggle-group-item]:hover:not([aria-pressed=true])]:border-ring [&_[data-slot=toggle-group-item]:hover:not([aria-pressed=true])]:bg-muted [&_[data-slot=toggle-group-item]:hover:not([aria-pressed=true])]:text-foreground [&_[data-slot=toggle-group-item][aria-pressed=true]]:border-primary [&_[data-slot=toggle-group-item][aria-pressed=true]]:bg-primary [&_[data-slot=toggle-group-item][aria-pressed=true]]:text-primary-foreground flex-wrap [&_[data-slot=toggle-group-item]]:cursor-pointer [&_[data-slot=toggle-group-item]>svg]:invisible [&_[data-slot=toggle-group-item][aria-pressed=true]>svg]:visible"
              multiple
              onValueChange={(values) => daysField.onChange(values.map(Number))}
              value={(daysField.input ?? []).map(String)}
              variant="outline"
            >
              {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((day, index) => (
                <ToggleGroupItem key={day} value={String(index)}>
                  <CheckIcon aria-hidden="true" data-icon="inline-start" />
                  {day}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </Field>
          {inputRows([
            ["start", "Start", "schedule-start", { type: "time" }],
            ["end", "End", "schedule-end", { type: "time" }],
          ])}
        </FieldGroup>
      </FieldSet>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <Button className="self-start" disabled={busy} type="submit">
        {busy ? "Saving…" : "Save transfer controls"}
      </Button>
    </Form>
  );
}
