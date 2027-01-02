"use no memo";

import { Form, getDeepError, useField, useForm } from "@formisch/react";
import { useQuery } from "@teyik0/furin/client";
import { useState } from "react";

import type { Settings } from "../api/modules/torrents/helpers/settings-model";
import { trackerRuleFormSchema } from "../api/modules/torrents/model";
import { useAsyncAction } from "../hooks/use-async-action";
import type { useSettingsAction } from "../hooks/use-settings-action";
import { api } from "../lib/client";
import { useSeedingConfirmation } from "./seeding-confirmation";
import { limitOrigin, SeedingRuleFields, seedingRuleInput } from "./seeding-rule-fields";
import { Alert, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "./ui/field";
import { Input } from "./ui/input";

type TrackerRule = Settings["trackerSeeding"][number];

const stopReasons = {
  inactive: "inactive seeding time",
  ratio: "share ratio",
  time: "seeding time",
};

export function TrackerSeeding({
  save,
  settings,
}: {
  save: ReturnType<typeof useSettingsAction>["saveSettings"];
  settings: Settings;
}) {
  const { confirmation, confirmSeeding } = useSeedingConfirmation();
  const [adding, setAdding] = useState(false);
  const rules = settings.trackerSeeding;
  const replace = async (host: string | null, rule: TrackerRule | null) => {
    const trackerSeeding = [
      ...rules.filter((item) => item.host !== host),
      ...(rule ? [rule] : []),
    ].toSorted((one, other) => one.host.localeCompare(other.host));
    if (!(await confirmSeeding({ change: "settings", trackerSeeding }))) {
      return false;
    }
    await save({ trackerSeeding });
    return true;
  };
  return (
    <FieldSet>
      {confirmation}
      <FieldLegend>Seeding limits per tracker</FieldLegend>
      <FieldDescription>
        They come before the limits of a tab and the server; a torrent&apos;s own limits come first.
        A rule covers the host and its subdomains. When several of a torrent&apos;s trackers have a
        rule, the first one in its list applies. Empty fields inherit; -1 is unlimited.
      </FieldDescription>
      {rules.map((rule) => (
        <TrackerRuleForm
          key={JSON.stringify(rule)}
          remove={() => replace(rule.host, null)}
          rule={rule}
          save={(next) => replace(rule.host, next)}
        />
      ))}
      {adding ? (
        <TrackerRuleForm
          key="new"
          remove={() => {
            setAdding(false);
            return Promise.resolve();
          }}
          rule={null}
          save={async (next) => {
            if (await replace(next.host, next)) {
              setAdding(false);
            }
          }}
        />
      ) : (
        <Button
          className="self-start"
          disabled={rules.length >= 100}
          onClick={() => setAdding(true)}
          size="sm"
          type="button"
          variant="outline"
        >
          Add a tracker
        </Button>
      )}
      <LimitRemovals />
    </FieldSet>
  );
}

function TrackerRuleForm({
  remove,
  rule,
  save,
}: {
  remove: () => Promise<unknown>;
  rule: TrackerRule | null;
  save: (rule: TrackerRule) => Promise<unknown>;
}) {
  const form = useForm({
    initialInput: { host: rule?.host ?? "", limits: seedingRuleInput(rule?.limits ?? null) },
    schema: trackerRuleFormSchema,
  });
  const host = useField(form, { path: ["host"] });
  const limits = useField(form, { path: ["limits"] });
  const { busy, error, run } = useAsyncAction("Unable to save this tracker's limits");
  const failure = getDeepError(form) ?? error;
  const id = `tracker-${rule?.host ?? "new"}`;
  return (
    <Form
      className="border-border rounded-[14px] border p-5 max-[760px]:px-4"
      of={form}
      onSubmit={(input) => run(() => save(input))}
    >
      <FieldGroup>
        <Field data-invalid={Boolean(host.errors)}>
          <FieldLabel htmlFor={`${id}-host`}>Tracker</FieldLabel>
          <Input
            {...host.props}
            aria-invalid={Boolean(host.errors)}
            autoComplete="off"
            disabled={busy}
            id={`${id}-host`}
            placeholder="tracker.example.org"
            spellCheck={false}
            value={host.input ?? ""}
          />
        </Field>
        <SeedingRuleFields
          disabled={busy}
          id={id}
          onChange={limits.onChange}
          value={limits.input}
        />
        {failure ? (
          <Alert variant="destructive">
            <AlertDescription>{failure}</AlertDescription>
          </Alert>
        ) : null}
        <div className="flex gap-2">
          <Button disabled={busy} size="sm" type="submit">
            Save
          </Button>
          <Button
            disabled={busy}
            onClick={() => void run(remove)}
            size="sm"
            type="button"
            variant="outline"
          >
            {rule ? "Delete rule" : "Cancel"}
          </Button>
        </div>
      </FieldGroup>
    </Form>
  );
}

function LimitRemovals() {
  const { data } = useQuery(api.seeding.removals.get.live());
  const removals = Array.isArray(data) ? data : [];
  if (removals.length === 0) {
    return null;
  }
  return (
    <details>
      <summary className="cursor-pointer text-[13px] font-semibold">
        Removed by a limit ({removals.length})
      </summary>
      <ul className="mt-3 flex flex-col gap-3 text-[12.5px]">
        {removals.map((removal) => (
          <li className="wrap-anywhere" key={`${removal.id}:${removal.removedAt}`}>
            <span className="font-semibold">{removal.name}</span>
            <span className="text-muted-foreground block">
              {new Date(removal.removedAt).toLocaleString()} · {stopReasons[removal.reason]} set by{" "}
              {limitOrigin(removal.rule)}
            </span>
            <span className="text-muted-foreground block">Files kept in {removal.folder}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}
