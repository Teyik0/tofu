import { OptionSelect } from "./option-select";
import { Field, FieldLabel } from "./ui/field";
import { Input } from "./ui/input";

export interface SeedingRuleInput {
  action: "inherit" | "pause" | "remove";
  inactiveMinutes: string;
  minutes: string;
  ratio: string;
}

interface Limit {
  from: string;
  name: string | null;
  value: number | string;
}

const actionLabels = { pause: "Pause", remove: "Remove from the list, keep the files" };

export function limitOrigin({ from, name }: Pick<Limit, "from" | "name">) {
  const place = from === "category" ? "tab" : from;
  return name === null ? `this ${place}` : `${place} ${name}`;
}

export function seedingRuleInput(
  rule: {
    action: "pause" | "remove" | null;
    inactiveMinutes: number | null;
    minutes: number | null;
    ratio: number | null;
  } | null,
): SeedingRuleInput {
  return {
    action: rule?.action ?? "inherit",
    inactiveMinutes: String(rule?.inactiveMinutes ?? ""),
    minutes: String(rule?.minutes ?? ""),
    ratio: String(rule?.ratio ?? ""),
  };
}

export function SeedingRuleFields({
  disabled,
  id,
  inherited,
  onChange,
  value: input,
}: {
  disabled: boolean;
  id: string;
  inherited?: Record<keyof SeedingRuleInput, Limit> | null;
  onChange: (value: SeedingRuleInput) => void;
  value: { [Field in keyof SeedingRuleInput]?: SeedingRuleInput[Field] | undefined } | undefined;
}) {
  const value: SeedingRuleInput = {
    action: input?.action ?? "inherit",
    inactiveMinutes: input?.inactiveMinutes ?? "",
    minutes: input?.minutes ?? "",
    ratio: input?.ratio ?? "",
  };
  const placeholder = (field: "inactiveMinutes" | "minutes" | "ratio") => {
    const limit = inherited?.[field];
    if (!limit || limit.from === "torrent") {
      return "Inherit";
    }
    return `${Number(limit.value) < 0 ? "Unlimited" : limit.value} · from ${limitOrigin(limit)}`;
  };
  const action = inherited?.action;
  const inheritedAction =
    action && action.from !== "torrent"
      ? `Inherit (${action.value === "remove" ? "remove" : "pause"}, from ${limitOrigin(action)})`
      : "Inherit";
  return (
    <>
      {(
        [
          ["ratio", "Share ratio", 0.01],
          ["minutes", "Seeding time (minutes)", 0.1],
          ["inactiveMinutes", "Inactive seeding time (minutes)", 0.1],
        ] as const
      ).map(([name, label, step]) => (
        <Field key={name}>
          <FieldLabel htmlFor={`${name}-${id}`}>{label}</FieldLabel>
          <Input
            disabled={disabled}
            id={`${name}-${id}`}
            min={-1}
            name={name}
            onChange={(event) => onChange({ ...value, [name]: event.target.value })}
            placeholder={placeholder(name)}
            step={step}
            type="number"
            value={value[name]}
          />
        </Field>
      ))}
      <Field>
        <FieldLabel htmlFor={`action-${id}`}>At the limit</FieldLabel>
        <OptionSelect
          disabled={disabled}
          id={`action-${id}`}
          onValueChange={(next) => onChange({ ...value, action: next })}
          options={[
            { label: inheritedAction, value: "inherit" },
            { label: actionLabels.pause, value: "pause" },
            { label: actionLabels.remove, value: "remove" },
          ]}
          value={value.action}
        />
      </Field>
    </>
  );
}
