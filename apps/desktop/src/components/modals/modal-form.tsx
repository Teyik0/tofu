"use no memo";

import type { FormSchema, FormStore } from "@formisch/react";
import { Form, getDeepError } from "@formisch/react";
import { LoaderCircleIcon } from "lucide-react";
import type { ReactNode } from "react";

import type { LiveState } from "../../api/modules/torrents/helpers/projection";
import { useAsyncAction } from "../../hooks/use-async-action";
import type { LibraryReport } from "../../lib/bulk-report";
import { FailureList } from "../failure-list";
import { Alert, AlertDescription } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { FieldGroup } from "../ui/field";
import type { FormModalKind } from "./modal";

export function ModalFrame({
  remove,
  title,
  description,
  children,
  close,
}: {
  remove: boolean;
  title: string;
  description: string;
  children: ReactNode;
  close: () => void;
}) {
  const onOpenChange = (value: boolean) => {
    if (!value) {
      close();
    }
  };
  return remove ? (
    <AlertDialog onOpenChange={onOpenChange} open>
      <AlertDialogContent className="[&_details]:text-muted-foreground max-h-[90vh] w-[min(480px,calc(100vw-32px))] max-w-[480px] overflow-y-auto p-6 data-[size=default]:max-w-[480px] data-[size=sm]:max-w-[480px] **:data-[slot=alert-dialog-footer]:-mx-6 **:data-[slot=alert-dialog-footer]:mt-5 **:data-[slot=alert-dialog-footer]:-mb-6 **:data-[slot=alert-dialog-footer]:border-t **:data-[slot=alert-dialog-footer]:border-(--line) **:data-[slot=alert-dialog-footer]:px-6 **:data-[slot=alert-dialog-footer]:py-3.5 **:data-[slot=alert-dialog-header]:mb-1.5 **:data-[slot=alert-dialog-title]:text-[19px] **:data-[slot=alert-dialog-title]:font-[650] **:data-[slot=field-description]:wrap-anywhere **:data-[slot=input-group]:h-9 sm:max-w-[480px] data-[size=default]:sm:max-w-[480px] [&_details]:text-[11px] [&_details[open]_summary]:mb-3 [&_form]:min-w-0">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {children}
      </AlertDialogContent>
    </AlertDialog>
  ) : (
    <Dialog onOpenChange={onOpenChange} open>
      <DialogContent
        className="[&_details]:text-muted-foreground max-h-[90vh] w-[min(480px,calc(100vw-32px))] max-w-[480px] overflow-y-auto p-6 **:data-[slot=dialog-footer]:-mx-6 **:data-[slot=dialog-footer]:mt-5 **:data-[slot=dialog-footer]:-mb-6 **:data-[slot=dialog-footer]:border-t **:data-[slot=dialog-footer]:border-(--line) **:data-[slot=dialog-footer]:px-6 **:data-[slot=dialog-footer]:py-3.5 **:data-[slot=dialog-header]:mb-1.5 **:data-[slot=dialog-title]:text-[19px] **:data-[slot=dialog-title]:font-[650] **:data-[slot=field-description]:wrap-anywhere **:data-[slot=input-group]:h-9 sm:max-w-[480px] [&_details]:text-[11px] [&_details[open]_summary]:mb-3 [&_form]:min-w-0"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}

export interface ModalProps {
  activeDestination: string | null;
  close: () => void;
  data: LiveState;
  done: (id: string | null, destinationId: string | null) => Promise<void>;
  modal: FormModalKind;
}
export type OperationProps<Kind extends FormModalKind["type"]> = Omit<ModalProps, "modal"> & {
  modal: Extract<FormModalKind, { type: Kind }>;
};

export function useModalSubmission(done: ModalProps["done"], close: () => void) {
  const { error, run, setError } = useAsyncAction("An error occurred");
  const submit =
    (task: () => Promise<{ id: string | null; destinationId: string | null } | null>) => () =>
      run(async () => {
        const result = await task();
        if (result === null) {
          return;
        }
        await done(result.id, result.destinationId);
        close();
      });
  return { error, setError, submit };
}

export function ModalForm<Schema extends FormSchema>({
  form,
  error,
  failures,
  title,
  description,
  close,
  submit,
  label,
  pendingLabel,
  variant = "default",
  className,
  children,
  footer,
}: {
  form: FormStore<Schema>;
  error: string | null;
  failures?: LibraryReport["failures"];
  title: string;
  description: string;
  close: () => void;
  submit: () => Promise<void>;
  label: string;
  pendingLabel?: string;
  variant?: "default" | "destructive";
  className?: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const busy = form.isSubmitting;
  const failure = getDeepError(form) ?? error;
  const submitLabel = busy ? (pendingLabel ?? "One moment…") : label;
  const button = (
    <Button disabled={busy} type="submit" variant={variant}>
      {busy ? <LoaderCircleIcon className="animate-spin" data-icon="inline-start" /> : null}
      {submitLabel}
    </Button>
  );
  return (
    <ModalFrame
      close={() => {
        if (!busy) {
          close();
        }
      }}
      description={description}
      remove={variant === "destructive"}
      title={title}
    >
      <Form className={className} of={form} onSubmit={submit}>
        <FieldGroup>
          {children}
          {failure ? (
            <Alert variant="destructive">
              <AlertDescription>
                {failure}
                {failures ? <FailureList failures={failures} /> : null}
              </AlertDescription>
            </Alert>
          ) : null}
        </FieldGroup>
        {variant === "destructive" ? (
          <AlertDialogFooter className="mt-6">
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            {button}
          </AlertDialogFooter>
        ) : (
          <DialogFooter className="mt-6">
            {footer}
            <Button disabled={busy} onClick={close} type="button" variant="outline">
              Cancel
            </Button>
            {button}
          </DialogFooter>
        )}
      </Form>
    </ModalFrame>
  );
}
