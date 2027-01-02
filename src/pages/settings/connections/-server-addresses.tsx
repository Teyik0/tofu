"use no memo";

import type { FieldElementProps } from "@formisch/react";
import { CopyIcon, LinkIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { useState } from "react";

import { ActionTooltip } from "../../../components/action-tooltip";
import { Alert, AlertDescription } from "../../../components/ui/alert";
import { Button } from "../../../components/ui/button";
import { Field, FieldDescription, FieldLabel } from "../../../components/ui/field";
import { Input } from "../../../components/ui/input";
import { copyText } from "../../../lib/browser";
import type { ConnectionsState } from "./index";

export const header =
  "[&_h3]:text-muted-foreground flex items-center justify-between gap-3 max-[620px]:[&_button]:min-h-11 [&_h3]:text-[12px] [&_h3]:font-medium";
export const list = "border-border gap-0 overflow-hidden rounded-[14px] border";
export const row =
  "border-border flex items-center gap-3 px-5 py-[17px] not-first:border-t max-[620px]:flex-wrap max-[620px]:p-3.5";
export const rowIcon =
  "border-border bg-card text-muted-foreground grid size-8 shrink-0 place-items-center rounded-[9px] border [&_svg]:size-[17px]";
export const rowBody =
  "[&_p]:text-muted-foreground min-w-0 flex-1 [&_p]:mt-1 [&_p]:text-[11px] [&_p]:leading-[1.6] [&>strong]:text-[13px] [&>strong]:font-[550]";
export const rowTitle =
  "flex flex-wrap items-center gap-[7px] [&_strong]:text-[13px] [&_strong]:font-[550]";
export const oliveIcon = "size-[19px] shrink-0 text-(--olive)";
export const muted = "text-muted-foreground text-[11px] leading-[1.6]";
export const originCode = "mt-1.5 block font-mono text-[10px] wrap-anywhere text-(--olive)";
export const actions = "flex flex-wrap items-center gap-2.5 max-[620px]:[&_button]:min-h-11";
export const dialogClass = "max-h-[85vh] overflow-y-auto sm:max-w-[440px]";
export const statusLine =
  "text-muted-foreground flex items-center gap-1.5 text-[12px] [&_svg]:size-3.5 [&_svg]:text-(--olive)";

export function ErrorAlert({ message }: { message: string | null | undefined }) {
  return message ? (
    <Alert variant="destructive">
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  ) : null;
}

export function TextField({
  field,
  label,
  description,
  ...input
}: Omit<ComponentProps<typeof Input>, keyof FieldElementProps | "value"> & {
  field: {
    errors: [string, ...string[]] | null;
    input: string | null | undefined;
    onChange: (value: string) => void;
    props: FieldElementProps;
  };
  id: string;
  label: ReactNode;
  description?: ReactNode;
}) {
  return (
    <Field data-invalid={Boolean(field.errors)}>
      <FieldLabel htmlFor={input.id}>{label}</FieldLabel>
      <Input
        {...field.props}
        aria-invalid={Boolean(field.errors)}
        {...input}
        onChange={(event) => field.onChange(event.target.value)}
        value={field.input ?? ""}
      />
      {description ? <FieldDescription>{description}</FieldDescription> : null}
    </Field>
  );
}

/**
 * Addresses through which other devices reach this server, for every exposure that is on.
 * Loopback is never offered. Each address is a separate browser origin that pairs separately.
 */
export function serverAddresses(state: ConnectionsState) {
  if (state.container) {
    return state.addresses.map((url) => ({ label: "This server", url }));
  }
  const { lan, proxy, tailscale } = state.config;
  return [
    ...(lan.enabled ? state.addresses.map((url) => ({ label: "Local network HTTPS", url })) : []),
    ...(tailscale.enabled && tailscale.origin
      ? [{ label: "Tailscale HTTPS", url: tailscale.origin }]
      : []),
    ...(proxy.enabled && proxy.origin ? [{ label: "Custom HTTPS", url: proxy.origin }] : []),
  ];
}

export function ServerAddresses({ state }: { state: ConnectionsState }) {
  const [copied, setCopied] = useState<string | null>(null);
  const [clipboardFailed, setClipboardFailed] = useState(false);
  const addresses = serverAddresses(state);
  if (addresses.length === 0) {
    return null;
  }
  return (
    <section aria-labelledby="server-address-title" className="flex flex-col gap-2.5">
      <div className={header}>
        <h3 id="server-address-title">Server addresses</h3>
      </div>
      <div className={list}>
        {addresses.map((address) => (
          <div className={row} key={address.url}>
            <LinkIcon aria-hidden="true" className={oliveIcon} />
            <div className={rowBody}>
              <strong>{address.label}</strong>
              <code className={originCode}>{address.url}</code>
              <p>
                {copied === address.url
                  ? "Copied."
                  : clipboardFailed
                    ? "Clipboard unavailable. Select and copy the address above."
                    : address.label === "Local network HTTPS"
                      ? "Works on devices on this network that trust this server's certificate authority."
                      : address.label === "This server"
                        ? "Devices that can reach this address can connect with an invitation."
                        : "Reachability depends on the connecting device. Not verified on other devices yet."}
              </p>
            </div>
            <ActionTooltip>
              <Button
                aria-label={`Copy ${address.label} address`}
                onClick={async () => {
                  try {
                    await copyText(address.url);
                    setCopied(address.url);
                  } catch {
                    setCopied(null);
                    setClipboardFailed(true);
                  }
                }}
                size="icon"
                variant="ghost"
              >
                <CopyIcon />
              </Button>
            </ActionTooltip>
          </div>
        ))}
      </div>
    </section>
  );
}
