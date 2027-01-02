import { cn } from "cn";
import type { ComponentProps, ReactNode } from "react";

import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "../../components/ui/field";

export const rowClass =
  "border-border items-center gap-6 px-5 py-[22px] not-first:border-t has-[>[data-slot=field-content]]:items-center max-[760px]:flex-wrap max-[760px]:gap-4 max-[760px]:px-4 max-[760px]:py-[18px] [&_[data-slot=field-content]]:min-w-0 [&_[data-slot=field-content]]:gap-2 max-[760px]:[&_[data-slot=field-content]]:basis-full [&>input]:w-[150px] [&>input]:shrink-0";

export const pathRowClass =
  "border-border items-stretch gap-6 px-5 py-[22px] not-first:border-t max-[760px]:flex-wrap max-[760px]:gap-4 max-[760px]:px-4 max-[760px]:py-[18px] [&_[data-slot=field-content]]:min-w-0 [&_[data-slot=field-content]]:gap-2 max-[760px]:[&_[data-slot=field-content]]:basis-full [&>input]:w-[150px] [&>input]:shrink-0";

export function SettingsGroup({ children, legend }: { children: ReactNode; legend: string }) {
  return (
    <FieldSet>
      <FieldLegend>{legend}</FieldLegend>
      <FieldGroup className="border-border gap-0 overflow-hidden rounded-[14px] border">
        {children}
      </FieldGroup>
    </FieldSet>
  );
}

export function SettingsRow({
  children,
  className,
  description,
  descriptionId,
  htmlFor,
  label,
  ...props
}: ComponentProps<typeof Field> & {
  description: ReactNode;
  descriptionId?: string;
  htmlFor?: string;
  label: ReactNode;
}) {
  return (
    <Field className={cn(rowClass, className)} orientation="horizontal" {...props}>
      <FieldContent>
        <FieldLabel htmlFor={htmlFor}>{label}</FieldLabel>
        <FieldDescription id={descriptionId}>{description}</FieldDescription>
      </FieldContent>
      {children}
    </Field>
  );
}
