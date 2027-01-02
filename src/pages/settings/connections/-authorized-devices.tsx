"use no memo";

import { Form, getDeepError, useField, useForm } from "@formisch/react";
import { cn } from "cn";
import {
  BotIcon,
  CopyIcon,
  DownloadIcon,
  GlobeIcon,
  LaptopIcon,
  MoreHorizontalIcon,
  PlusIcon,
  ServerIcon,
  ShieldIcon,
} from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { encode } from "uqr";
import * as v from "valibot";

import { holds } from "../../../api/modules/access/helpers/grants";
import type { DeviceRole } from "../../../api/modules/access/model";
import {
  assistantSchema,
  deviceChangeSchema,
  invitationSchema,
} from "../../../api/modules/access/model";
import { ActionTooltip } from "../../../components/action-tooltip";
import { OptionSelect } from "../../../components/option-select";
import { Alert, AlertDescription } from "../../../components/ui/alert";
import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Checkbox } from "../../../components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../components/ui/dialog";
import { Field, FieldDescription, FieldLabel, FieldTitle } from "../../../components/ui/field";
import { Label } from "../../../components/ui/label";
import { RadioGroup, RadioGroupItem } from "../../../components/ui/radio-group";
import { copyText } from "../../../lib/browser";
import { api } from "../../../lib/client";
import { errorMessage } from "../../../lib/errors";
import type { ServerSession } from "../../../state/workspace";
import { ConnectDownloader } from "./-connect-downloader";
import {
  dialogClass,
  ErrorAlert,
  header,
  list,
  muted,
  originCode,
  row,
  rowBody,
  rowIcon,
  rowTitle,
  serverAddresses,
  statusLine,
  TextField,
} from "./-server-addresses";
import type { ConnectionsState } from "./index";

type DeviceSummary = NonNullable<
  Awaited<ReturnType<typeof api.access.devices.get>>["data"]
>[number];
type Invitation = NonNullable<Awaited<ReturnType<typeof api.access.invitations.post>>["data"]>;
type RequestStatus = NonNullable<
  Awaited<
    ReturnType<ReturnType<ReturnType<typeof api.access.devices>["reconnections"]>["get"]>
  >["data"]
>;

const roles: { description: string; label: string; value: DeviceRole }[] = [
  {
    description: "Browse the library, play videos and keep its own progress.",
    label: "Playback",
    value: "playback",
  },
  {
    description: "Playback, plus add, pause, resume and remove downloads in existing threads.",
    label: "Management",
    value: "management",
  },
  {
    description: "Management, plus settings, integrations and devices. Never host folders or apps.",
    label: "Administration",
    value: "administration",
  },
];
const expiries = [
  { label: "10 minutes", value: "10" },
  { label: "1 hour", value: "60" },
  { label: "24 hours", value: "1440" },
];
const kindIcons = {
  assistant: BotIcon,
  browser: GlobeIcon,
  desktop: LaptopIcon,
  downloader: DownloadIcon,
  server: ServerIcon,
};

function lastActive(time: number) {
  const minutes = Math.round((Date.now() - time) / 60_000);
  if (minutes < 2) {
    return "Active now";
  }
  if (minutes < 60) {
    return `Last active ${minutes} minutes ago`;
  }
  const hours = Math.round(minutes / 60);
  return hours < 48
    ? `Last active ${hours} hours ago`
    : `Last active ${new Date(time).toLocaleDateString()}`;
}

export function AuthorizedDevices({
  session,
  state,
}: {
  session: ServerSession;
  state: ConnectionsState | null;
}) {
  const [devices, setDevices] = useState<DeviceSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pairing, setPairing] = useState(false);
  const [addingAssistant, setAddingAssistant] = useState(false);
  const [managing, setManaging] = useState<DeviceSummary | "others" | null>(null);
  const reload = useCallback(async () => {
    const { data, error: failure } = await api.access.devices.get();
    if (failure) {
      setError(errorMessage(failure, "Unable to read authorized devices"));
      return;
    }
    setError(null);
    setDevices(data);
  }, []);
  const loadDevices = useCallback(
    (node: HTMLElement | null) => {
      if (node !== null) {
        void reload();
      }
    },
    [reload],
  );
  const listed = (devices?.length ?? 0) + (state?.container ? 0 : 1);
  const others = (devices ?? []).filter((device) => device.id !== session.caller.id);
  return (
    <section aria-labelledby="devices-title" className="flex flex-col gap-2.5" ref={loadDevices}>
      <div className={cn(header, "flex-wrap")}>
        <h3 id="devices-title">Authorized devices</h3>
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={state === null}
            onClick={() => setAddingAssistant(true)}
            variant="outline"
          >
            <BotIcon data-icon="inline-start" />
            Add an assistant
          </Button>
          <ConnectDownloader onCreated={reload} session={session} state={state} />
          <Button onClick={() => setPairing(true)} variant="outline">
            <PlusIcon data-icon="inline-start" />
            Pair a device
          </Button>
        </div>
      </div>
      <div aria-busy={devices === null} className={list}>
        {state?.container ? null : (
          <div className={row}>
            <span aria-hidden="true" className={rowIcon}>
              <ShieldIcon />
            </span>
            <div className={rowBody}>
              <div className={rowTitle}>
                <strong>
                  {session.capabilities.hostNative
                    ? "This computer"
                    : `${session.server.name}'s owner`}
                </strong>
                <Badge variant="outline">Owner</Badge>
              </div>
              <p>
                {session.capabilities.hostNative
                  ? "Full access on the host · Cannot be revoked remotely"
                  : "The host's own window or recovery command · Cannot be revoked remotely"}
              </p>
            </div>
          </div>
        )}
        {devices === null && !error ? (
          <div className={row}>
            <p className={muted}>Loading devices…</p>
          </div>
        ) : null}
        {devices?.map((device) => {
          const Icon = kindIcons[device.kind];
          return (
            <div className={row} key={device.id}>
              <span aria-hidden="true" className={rowIcon}>
                <Icon />
              </span>
              <div className={rowBody}>
                <div className={rowTitle}>
                  <strong>{device.label}</strong>
                  {device.id === session.caller.id ? (
                    <Badge variant="secondary">This session</Badge>
                  ) : null}
                  {device.owner ? <Badge variant="outline">Owner</Badge> : null}
                  {device.kind === "server" ? <Badge variant="outline">Linked server</Badge> : null}
                  {device.kind === "assistant" ? <Badge variant="outline">Assistant</Badge> : null}
                  {device.kind === "downloader" ? (
                    <Badge variant="outline">Sonarr or Radarr</Badge>
                  ) : null}
                </div>
                <p>
                  {device.owner
                    ? "Full access"
                    : `${roles.find((item) => item.value === device.role)?.label}${device.role === "playback" ? "" : device.canDeleteFiles ? " · Can delete files" : " · Cannot delete files"}`}{" "}
                  · {lastActive(device.lastSeenAt)}
                  {device.kind === "downloader" ? " · Does not expire" : ""}
                  {device.addedBy
                    ? ` · Added by ${device.addedBy.label}${device.addedBy.removed ? " (removed)" : ""}`
                    : ""}
                </p>
              </div>
              {holds(
                session.caller,
                device.owner ? { canDeleteFiles: true, role: "owner" } : device,
              ) && device.id !== session.caller.id ? (
                <ActionTooltip>
                  <Button
                    aria-label={`Manage ${device.label}`}
                    onClick={() => setManaging(device)}
                    size="icon"
                    variant="ghost"
                  >
                    <MoreHorizontalIcon />
                  </Button>
                </ActionTooltip>
              ) : null}
            </div>
          );
        })}
        <div className="border-border text-muted-foreground flex items-center justify-between gap-3 border-t px-5 py-1.5 text-[10px]">
          <span>
            {devices === null ? "" : `${listed} authorized device${listed === 1 ? "" : "s"}`}
          </span>
          {others.length > 0 ? (
            <Button className="min-h-11" onClick={() => setManaging("others")} variant="ghost">
              Revoke other devices
            </Button>
          ) : null}
        </div>
      </div>
      <ErrorAlert message={error} />
      {pairing ? (
        <PairDeviceDialog
          close={() => setPairing(false)}
          onCreated={reload}
          session={session}
          state={state}
        />
      ) : null}
      {addingAssistant && state ? (
        <AssistantDialog
          close={() => setAddingAssistant(false)}
          onCreated={reload}
          session={session}
          state={state}
        />
      ) : null}
      {managing ? (
        <DeviceDialog
          close={() => setManaging(null)}
          device={managing === "others" ? null : managing}
          onChanged={reload}
          session={session}
          state={state}
        />
      ) : null}
    </section>
  );
}

function QrCode({ value, label }: { value: string; label: string }) {
  const matrix = useMemo(() => encode(value, { border: 2 }).data, [value]);
  const size = matrix.length;
  return (
    <svg
      aria-label={label}
      className="mx-auto my-1.5 size-[168px] rounded-[6px] shadow-[0_0_0_1px_var(--border)]"
      role="img"
      shapeRendering="crispEdges"
      viewBox={`0 0 ${size} ${size}`}
    >
      <rect fill="#fff" height={size} width={size} />
      <path
        d={matrix
          .flatMap((line, y) => line.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : "")))
          .join("")}
        fill="#1d211b"
      />
    </svg>
  );
}

/** Role and file-deletion grants; an invitation describes each role and the caller's limits. */
function GrantFields({
  fixedRole,
  invitation,
  session,
  role: roleField,
  canDeleteFiles: deleteField,
}: {
  fixedRole?: boolean;
  invitation: boolean;
  session: ServerSession;
  role: { input: DeviceRole | undefined; onChange: (role: DeviceRole) => void };
  canDeleteFiles: { input: boolean | undefined; onChange: (allowed: boolean) => void };
}) {
  const prefix = invitation ? "pair" : "device";
  const labelId = invitation ? "invitation-role-label" : "device-role-label";
  const role = roleField.input ?? "playback";
  return (
    <>
      <Field hidden={fixedRole}>
        <FieldLabel id={labelId}>Access</FieldLabel>
        <RadioGroup
          aria-labelledby={labelId}
          onValueChange={(value) => {
            roleField.onChange(value as DeviceRole);
            if (value === "playback") {
              deleteField.onChange(false);
            }
          }}
          value={role}
        >
          {(invitation ? roles : [...roles].reverse()).map((item) => {
            const allowed = holds(session.caller, { canDeleteFiles: false, role: item.value });
            return (
              <Label
                className="border-border [&_small]:text-muted-foreground cursor-pointer items-start gap-2.5 rounded-[8px] border p-3 leading-normal font-normal data-[disabled=true]:cursor-default data-[disabled=true]:opacity-60 [&_small]:text-[10px] [&_strong]:text-[12px] [&_strong]:font-[550] [&>span]:flex [&>span]:flex-col [&>span]:gap-[3px]"
                data-disabled={!allowed}
                htmlFor={`${prefix}-role-${item.value}`}
                key={item.value}
              >
                <RadioGroupItem
                  disabled={!allowed}
                  id={`${prefix}-role-${item.value}`}
                  value={item.value}
                />
                <span>
                  <strong>{item.label}</strong>
                  {invitation || !allowed ? (
                    <small>
                      {allowed ? item.description : "You can grant only permissions you hold."}
                    </small>
                  ) : null}
                </span>
              </Label>
            );
          })}
        </RadioGroup>
      </Field>
      <Label
        className="border-border [&_small]:text-muted-foreground cursor-pointer items-start gap-2.5 rounded-[8px] border p-3 leading-normal font-normal [&_small]:text-[10px] [&_strong]:text-[12px] [&_strong]:font-[550] [&>span]:flex [&>span]:flex-col [&>span]:gap-[3px]"
        htmlFor={`${prefix}-delete-files`}
      >
        <Checkbox
          checked={deleteField.input ?? false}
          disabled={role === "playback" || !session.caller.canDeleteFiles}
          id={`${prefix}-delete-files`}
          onCheckedChange={(checked) => deleteField.onChange(checked === true)}
        />
        <span>
          <strong>Allow deleting downloaded files</strong>
          <small>
            {role === "playback"
              ? "Requires Management or Administration access."
              : session.caller.canDeleteFiles || !invitation
                ? "Removing a torrent with its files cannot be undone."
                : "You can grant only permissions you hold."}
          </small>
        </span>
      </Label>
    </>
  );
}

/**
 * Edits one device's name and grants, or revokes it; with no device, revokes every device the
 * current session may manage. Results are shown only once the server confirms them.
 */
function DeviceDialog({
  device,
  session,
  state,
  close,
  onChanged,
}: {
  device: DeviceSummary | null;
  session: ServerSession;
  state: ConnectionsState | null;
  close: () => void;
  onChanged: () => Promise<void>;
}) {
  const form = useForm({
    initialInput: {
      canDeleteFiles: device?.canDeleteFiles ?? false,
      label: device?.label ?? "",
      role: device?.role ?? "playback",
    },
    schema: v.object({
      canDeleteFiles: deviceChangeSchema.entries.canDeleteFiles.wrapped,
      label: v.pipe(v.string(), v.trim(), deviceChangeSchema.entries.label.wrapped),
      role: deviceChangeSchema.entries.role.wrapped,
    }),
  });
  const labelField = useField(form, { path: ["label"] });
  const roleField = useField(form, { path: ["role"] });
  const deleteField = useField(form, { path: ["canDeleteFiles"] });
  const [selectedAddress, setSelectedAddress] = useState("");
  const addresses = state ? serverAddresses(state) : [];
  const address = addresses.find((item) => item.url === selectedAddress) ?? addresses[0];
  const [revoking, setRevoking] = useState(device === null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (task: () => Promise<{ error: unknown }>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      const { error: failure } = await task();
      if (failure) {
        setError(errorMessage(failure, fallback));
        return;
      }
      await onChanged();
      close();
    } catch {
      setError(`${fallback}. ${session.server.name} could not be reached; nothing changed.`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog onOpenChange={(open) => !open && close()} open>
      <DialogContent className={dialogClass}>
        <DialogHeader>
          <DialogTitle>
            {revoking
              ? device
                ? `Revoke ${device.label}?`
                : "Revoke other devices?"
              : "Edit access"}
          </DialogTitle>
          <DialogDescription>
            {revoking ? (
              device ? (
                `${device.label} loses access to ${session.server.name} immediately. Playback in progress stops; files already sent stay on that device.`
              ) : (
                `Every device you manage loses access to ${session.server.name} immediately. This session stays signed in.`
              )
            ) : (
              <>Changes apply to {session.server.name} as soon as they are saved.</>
            )}
          </DialogDescription>
        </DialogHeader>
        {revoking ? null : (
          <>
            {device?.kind === "assistant" || device?.kind === "downloader" ? null : (
              <Field>
                <FieldTitle>Open on your device</FieldTitle>
                {address ? (
                  <div className="flex flex-col gap-3">
                    {addresses.length > 1 ? (
                      <OptionSelect
                        ariaLabel="Server address to open"
                        disabled={false}
                        onValueChange={setSelectedAddress}
                        options={addresses.map((item) => ({
                          label: `${item.label} · ${item.url}`,
                          value: item.url,
                        }))}
                        value={address.url}
                      />
                    ) : null}
                    {device?.kind === "browser" ? null : (
                      <QrCode
                        label={`QR code to open ${session.server.name}`}
                        value={address.url}
                      />
                    )}
                    <code className={originCode}>{address.url}</code>
                    <p className={muted}>
                      Open this address in a browser that is already connected. To connect another
                      browser, request authorization below.
                    </p>
                    {device?.kind === "browser" ? (
                      <BrowserReconnection
                        device={device}
                        key={address.url}
                        onChanged={onChanged}
                        origin={address.url}
                      />
                    ) : null}
                  </div>
                ) : (
                  <p className={muted}>
                    {state
                      ? "Turn on remote access to show a QR code for this server."
                      : "Server addresses are not available yet."}
                  </p>
                )}
              </Field>
            )}
            <Form
              className="flex flex-col gap-4"
              id="device-access-form"
              of={form}
              onSubmit={async (input) => {
                await run(
                  () =>
                    api.access.devices({ id: device?.id ?? "" }).patch(
                      device?.owner
                        ? { label: input.label }
                        : {
                            canDeleteFiles: input.role !== "playback" && input.canDeleteFiles,
                            label: input.label,
                            role: input.role,
                          },
                    ),
                  "Unable to change access",
                );
              }}
            >
              <TextField
                description={
                  device?.kind === "downloader"
                    ? "A new name does not change the user name it signs in with."
                    : undefined
                }
                field={{ ...labelField }}
                id="device-label"
                label="Device name"
                maxLength={64}
              />
              {device?.owner ? null : (
                <GrantFields
                  canDeleteFiles={{ ...deleteField }}
                  fixedRole={device?.kind === "downloader"}
                  invitation={false}
                  role={{ ...roleField }}
                  session={session}
                />
              )}
            </Form>
          </>
        )}
        <ErrorAlert message={error ?? getDeepError(form)} />
        <DialogFooter>
          {revoking ? (
            <>
              <Button
                disabled={busy}
                onClick={device ? () => setRevoking(false) : close}
                variant="ghost"
              >
                Cancel
              </Button>
              <Button
                disabled={busy}
                onClick={() =>
                  void run(
                    () =>
                      device
                        ? api.access.devices({ id: device.id }).delete()
                        : api.access.devices["revoke-others"].post(),
                    "Unable to revoke access",
                  )
                }
                variant="destructive"
              >
                {busy ? "Revoking…" : "Revoke"}
              </Button>
            </>
          ) : (
            <>
              <Button className="mr-auto" onClick={() => setRevoking(true)} variant="ghost">
                Revoke access
              </Button>
              <Button onClick={close} variant="ghost">
                Cancel
              </Button>
              <Button
                disabled={busy || !labelField.input?.trim()}
                form="device-access-form"
                type="submit"
              >
                {busy ? "Saving…" : "Save"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PairDeviceDialog({
  session,
  state,
  close,
  onCreated,
}: {
  session: ServerSession;
  state: ConnectionsState | null;
  close: () => void;
  onCreated: () => Promise<void>;
}) {
  const form = useForm({
    initialInput: { canDeleteFiles: false, expiry: "10", label: "New device", role: "playback" },
    schema: v.object({
      canDeleteFiles: invitationSchema.entries.canDeleteFiles,
      expiry: v.pipe(v.string(), v.toNumber(), invitationSchema.entries.expiresInMinutes),
      label: v.pipe(v.string(), v.trim(), invitationSchema.entries.label),
      role: invitationSchema.entries.role,
    }),
  });
  const labelField = useField(form, { path: ["label"] });
  const roleField = useField(form, { path: ["role"] });
  const deleteField = useField(form, { path: ["canDeleteFiles"] });
  const { input: expiry = "", onChange: setExpiry } = useField(form, { path: ["expiry"] });
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const addresses = state ? serverAddresses(state) : [];
  const [address, setAddress] = useState(addresses[0]?.url ?? "");
  const link = invitation && address ? `${address}/pair#i=${invitation.secret}` : null;
  const paceRemaining = useCallback((node: HTMLParagraphElement | null) => {
    if (node === null) {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);

  const create = async (input: {
    label: string;
    role: DeviceRole;
    canDeleteFiles: boolean;
    expiry: number;
  }) => {
    setBusy(true);
    setError(null);
    try {
      const { data, error: failure } = await api.access.invitations.post({
        canDeleteFiles: input.role !== "playback" && input.canDeleteFiles,
        expiresInMinutes: input.expiry,
        label: input.label,
        role: input.role,
      });
      if (failure) {
        setError(errorMessage(failure, "Unable to create the invitation"));
        return;
      }
      setInvitation(data);
      setNow(Date.now());
      await onCreated();
    } finally {
      setBusy(false);
    }
  };

  const copy = async (text: string, what: string) => {
    try {
      await copyText(text);
      setCopied(what);
    } catch {
      setError(`Clipboard unavailable. Select and copy the ${what} below.`);
    }
  };

  const revoke = async () => {
    if (!invitation) {
      return;
    }
    const { error: failure } = await api.access
      .invitations({ id: invitation.invitation.id })
      .delete();
    if (failure) {
      setError(errorMessage(failure, "Unable to revoke the invitation"));
      return;
    }
    close();
  };

  const minutes = invitation
    ? Math.max(0, Math.ceil((invitation.invitation.expiresAt - now) / 60_000))
    : 0;
  return (
    <Dialog onOpenChange={(open) => !open && close()} open>
      <DialogContent className={dialogClass}>
        <DialogHeader>
          <DialogTitle>{invitation ? "Invitation ready" : "Pair a device"}</DialogTitle>
          <DialogDescription>
            {invitation
              ? `Open this link or scan the code on the device you want to connect to ${session.server.name}. It works once, at the address it was opened with.`
              : `Create a one-time invitation for ${session.server.name}.`}
          </DialogDescription>
        </DialogHeader>
        {invitation ? (
          <div className="flex flex-col gap-3">
            {addresses.length === 0 ? (
              <Alert>
                <AlertDescription>
                  Turn on remote access first so other devices can reach this server. You can still
                  use the code on a device that already knows its address.
                </AlertDescription>
              </Alert>
            ) : addresses.length > 1 ? (
              <OptionSelect
                ariaLabel="Address for this invitation"
                className="w-full"
                disabled={false}
                onValueChange={setAddress}
                options={addresses.map((item) => ({
                  label: `${item.label} · ${item.url}`,
                  value: item.url,
                }))}
                value={address}
              />
            ) : null}
            {link ? (
              <QrCode
                label={`QR code for an invitation to ${new URL(address).host}`}
                value={link}
              />
            ) : null}
            <div className="[&_span]:text-muted-foreground flex items-center justify-center gap-2.5 [&_span]:text-[11px] [&_strong]:font-mono [&_strong]:text-[18px] [&_strong]:tracking-[1.5px]">
              <span>Code</span>
              <strong>{invitation.code}</strong>
              <Button
                aria-label="Copy invitation code"
                onClick={() => void copy(invitation.code, "code")}
                size="icon"
                variant="ghost"
              >
                <CopyIcon />
              </Button>
            </div>
            <p className={muted} ref={paceRemaining}>
              Expires at{" "}
              {new Date(invitation.invitation.expiresAt).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              })}{" "}
              ({minutes > 0 ? `in ${minutes} min` : "expired"}). Anyone with this invitation can
              connect with {roles.find((item) => item.value === invitation.invitation.role)?.label}{" "}
              access until it is used. It cannot be shown again after you close this window.
            </p>
            {copied ? (
              <p className={statusLine} role="status">
                The {copied} is copied.
              </p>
            ) : null}
          </div>
        ) : (
          <Form className="flex flex-col gap-4" id="pair-device-form" of={form} onSubmit={create}>
            <TextField
              field={{ ...labelField }}
              id="invitation-label"
              label="Device name"
              maxLength={64}
            />
            <GrantFields
              canDeleteFiles={{ ...deleteField }}
              invitation
              role={{ ...roleField }}
              session={session}
            />
            <Field>
              <FieldLabel htmlFor="invitation-expiry">Invitation expires after</FieldLabel>
              <OptionSelect
                ariaLabel="Invitation expires after"
                className="w-full"
                disabled={false}
                id="invitation-expiry"
                onValueChange={setExpiry}
                options={expiries}
                value={expiry}
              />
              <FieldDescription>Unused invitations stop working after this time.</FieldDescription>
            </Field>
          </Form>
        )}
        <ErrorAlert message={error ?? getDeepError(form)} />
        <DialogFooter>
          {invitation ? (
            <>
              <Button onClick={() => void revoke()} variant="ghost">
                Revoke invitation
              </Button>
              {link ? (
                <Button onClick={() => void copy(link, "link")} variant="outline">
                  Copy link
                </Button>
              ) : null}
              <Button onClick={close}>Done</Button>
            </>
          ) : (
            <>
              <Button onClick={close} variant="ghost">
                Cancel
              </Button>
              <Button
                disabled={busy || !labelField.input?.trim()}
                form="pair-device-form"
                type="submit"
              >
                {busy ? "Creating…" : "Create invitation"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function BrowserReconnection({
  device,
  origin,
  onChanged,
}: {
  device: DeviceSummary;
  origin: string;
  onChanged: () => Promise<void>;
}) {
  const [request, setRequest] = useState<{ id: string; url: string } | null>(null);
  const [status, setStatus] = useState<RequestStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const checkRequest = useCallback(
    (node: HTMLDivElement | null) => {
      if (node === null || request === null) {
        return;
      }
      let active = true;
      let timer: ReturnType<typeof setTimeout>;
      const poll = async () => {
        try {
          const { data, error: failure } = await api.access
            .devices({ id: device.id })
            .reconnections({ requestId: request.id })
            .get({ fetch: { signal: AbortSignal.timeout(10_000) } });
          if (!active) {
            return;
          }
          if (failure) {
            setError(errorMessage(failure, "Unable to check the connection request."));
            setStatus(null);
            setRequest(null);
            return;
          }
          setStatus(data);
          if (data.completed) {
            await onChanged();
            return;
          }
        } catch {
          if (active) {
            setError(
              "The server could not be reached. The request still expires after one minute.",
            );
          }
        }
        if (active) {
          timer = setTimeout(poll, 1500);
        }
      };
      void poll();
      return () => {
        active = false;
        clearTimeout(timer);
        const cancel = async () => {
          try {
            await api.access
              .devices({ id: device.id })
              .reconnections({ requestId: request.id })
              .post({ approve: false, code: "" });
          } catch {
            // A disconnected host still discards this request at its deadline.
          }
        };
        void cancel();
      };
    },
    [device.id, onChanged, request],
  );

  return (
    <div className="flex flex-col gap-3" ref={checkRequest}>
      {request ? null : <QrCode label="QR code to open the server" value={origin} />}
      <p className={muted}>
        Authorize a new browser with {device.label}'s profile and current permissions. Existing
        connections stay signed in.
      </p>
      <ErrorAlert message={error} />
      {request && !status?.code && !status?.completed ? (
        <QrCode label="QR code to request browser access" value={request.url} />
      ) : null}
      {request && !status?.code ? (
        <p role="status">
          Scan this QR code within one minute. Scanning alone does not grant access.
        </p>
      ) : null}
      {status?.code && !status.completed ? (
        <Alert>
          <AlertDescription className="flex flex-col gap-3">
            <p>Connection requested by {status.label}. This name is supplied by the browser.</p>
            <p>Approve only if this exact code appears on the browser you are connecting:</p>
            <strong className="font-mono text-2xl tracking-widest">{status.code}</strong>
            <Button
              disabled={busy || status.approved}
              onClick={async () => {
                if (!request) {
                  return;
                }
                setBusy(true);
                setError(null);
                try {
                  const { error: failure } = await api.access
                    .devices({ id: device.id })
                    .reconnections({ requestId: request.id })
                    .post(
                      { approve: true, code: status.code ?? "" },
                      { fetch: { signal: AbortSignal.timeout(10_000) } },
                    );
                  if (failure) {
                    setError(errorMessage(failure, "Unable to approve this browser."));
                    return;
                  }
                  setStatus({ ...status, approved: true });
                } catch {
                  setError(
                    "The server could not be reached. Check the request before trying again.",
                  );
                } finally {
                  setBusy(false);
                }
              }}
            >
              {status.approved
                ? "Approved — waiting for browser…"
                : "Codes match — approve connection"}
            </Button>
            <Button
              disabled={busy}
              onClick={() => {
                setRequest(null);
                setStatus(null);
              }}
              variant="outline"
            >
              Reject request
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {status?.completed ? (
        <p role="status">Browser connected. It is listed separately in Authorized devices.</p>
      ) : null}
      <Button
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            const { data, error: failure } = await api.access
              .devices({ id: device.id })
              .reconnections.post({ origin }, { fetch: { signal: AbortSignal.timeout(10_000) } });
            if (failure) {
              setError(errorMessage(failure, "Unable to prepare reconnection."));
              return;
            }
            const url = new URL("/reconnect", origin);
            url.hash = new URLSearchParams({ reconnect: data.secret }).toString();
            setStatus(null);
            setRequest({ id: data.id, url: url.href });
          } catch {
            setError("The server could not be reached. No access was granted.");
          } finally {
            setBusy(false);
          }
        }}
        variant="outline"
      >
        {request ? "Generate a new QR code" : "Authorize a browser connection"}
      </Button>
    </div>
  );
}

function AssistantDialog({
  session,
  state,
  close,
  onCreated,
}: {
  session: ServerSession;
  state: ConnectionsState;
  close: () => void;
  onCreated: () => Promise<void>;
}) {
  const form = useForm({
    initialInput: { canDeleteFiles: false, label: "Claude Code", role: "management" },
    schema: v.object({
      canDeleteFiles: assistantSchema.entries.canDeleteFiles,
      label: v.pipe(v.string(), v.trim(), assistantSchema.entries.label),
      role: assistantSchema.entries.role,
    }),
  });
  const labelField = useField(form, { path: ["label"] });
  const roleField = useField(form, { path: ["role"] });
  const deleteField = useField(form, { path: ["canDeleteFiles"] });
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const local = `http://${state.listening.hostname}:${state.listening.port}`;
  const addresses = [
    ...(state.container ? [] : [{ label: `On ${session.server.name}`, url: local }]),
    ...serverAddresses(state),
  ];
  const [address, setAddress] = useState(addresses[0]?.url ?? local);
  const shellAddress = address.replaceAll(/[^\w.:/-]/gu, "\\$&");
  const command = `claude mcp add --transport http tofu ${shellAddress}/mcp --header "Authorization: Bearer ${token}"`;

  const copy = async (text: string, what: string) => {
    try {
      await copyText(text);
      setCopied(what);
    } catch {
      setError(`Clipboard unavailable. Select and copy the ${what} below.`);
    }
  };

  return (
    <Dialog onOpenChange={(open) => !open && close()} open>
      <DialogContent className={dialogClass}>
        <DialogHeader>
          <DialogTitle>{token ? "Assistant ready" : "Add an assistant"}</DialogTitle>
          <DialogDescription>
            {token
              ? "Run this command to connect Claude Code, or give the address and the token to another MCP client."
              : `Let an AI assistant control the torrents of ${session.server.name} through MCP.`}
          </DialogDescription>
        </DialogHeader>
        {token ? (
          <div className="flex flex-col gap-3">
            {addresses.length > 1 ? (
              <OptionSelect
                ariaLabel="Address the assistant connects to"
                className="w-full"
                disabled={false}
                onValueChange={setAddress}
                options={addresses.map((item) => ({
                  label: `${item.label} · ${item.url}`,
                  value: item.url,
                }))}
                value={address}
              />
            ) : null}
            <code className={originCode}>{command}</code>
            <p className={muted}>
              Anyone with this token has the access you chose. It cannot be shown again after you
              close this window, and it stops working after 30 days without use or when you revoke
              the assistant.
            </p>
            {copied ? (
              <p className={statusLine} role="status">
                The {copied} is copied.
              </p>
            ) : null}
          </div>
        ) : (
          <Form
            className="flex flex-col gap-4"
            id="assistant-form"
            of={form}
            onSubmit={async (input) => {
              setError(null);
              const { data, error: failure } = await api.access.assistants.post({
                ...input,
                canDeleteFiles: input.role !== "playback" && input.canDeleteFiles,
              });
              if (failure) {
                setError(errorMessage(failure, "Unable to add the assistant"));
                return;
              }
              setToken(data.token);
              await onCreated();
            }}
          >
            <TextField field={{ ...labelField }} id="assistant-label" label="Name" maxLength={64} />
            <GrantFields
              canDeleteFiles={{ ...deleteField }}
              invitation
              role={{ ...roleField }}
              session={session}
            />
          </Form>
        )}
        <ErrorAlert message={error ?? getDeepError(form)} />
        <DialogFooter>
          {token ? (
            <>
              <Button onClick={() => void copy(token, "token")} variant="ghost">
                Copy token
              </Button>
              <Button onClick={() => void copy(command, "command")} variant="outline">
                Copy command
              </Button>
              <Button onClick={close}>Done</Button>
            </>
          ) : (
            <>
              <Button onClick={close} variant="ghost">
                Cancel
              </Button>
              <Button
                disabled={form.isSubmitting || !labelField.input?.trim()}
                form="assistant-form"
                type="submit"
              >
                {form.isSubmitting ? "Adding…" : "Add assistant"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
