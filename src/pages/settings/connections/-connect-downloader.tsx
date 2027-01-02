"use no memo";

import { Form, getDeepError, useField, useForm } from "@formisch/react";
import { DownloadIcon } from "lucide-react";
import { useState } from "react";

import { downloaderSchema } from "../../../api/modules/access/model";
import { OptionSelect } from "../../../components/option-select";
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
import { Label } from "../../../components/ui/label";
import { copyText } from "../../../lib/browser";
import { api } from "../../../lib/client";
import { errorMessage } from "../../../lib/errors";
import type { ServerSession } from "../../../state/workspace";
import {
  dialogClass,
  ErrorAlert,
  muted,
  originCode,
  serverAddresses,
  statusLine,
  TextField,
} from "./-server-addresses";
import type { ConnectionsState } from "./index";

interface Props {
  onCreated: () => Promise<void>;
  session: ServerSession;
  state: ConnectionsState | null;
}

export function ConnectDownloader({ onCreated, session, state }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button disabled={state === null} onClick={() => setOpen(true)} variant="outline">
        <DownloadIcon data-icon="inline-start" />
        Connect Sonarr or Radarr
      </Button>
      {open && state ? (
        <DownloaderDialog
          close={() => setOpen(false)}
          onCreated={onCreated}
          session={session}
          state={state}
        />
      ) : null}
    </>
  );
}

function focusHeading(heading: HTMLHeadingElement | null) {
  heading?.focus();
}

function DownloaderDialog({
  close,
  onCreated,
  session,
  state,
}: Omit<Props, "state"> & { close: () => void; state: ConnectionsState }) {
  const form = useForm({
    initialInput: { canDeleteFiles: session.caller.canDeleteFiles, userName: "sonarr" },
    schema: downloaderSchema,
  });
  const userNameField = useField(form, { path: ["userName"] });
  const deleteField = useField(form, { path: ["canDeleteFiles"] });
  const [credentials, setCredentials] = useState<{ password: string; userName: string } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const local = `http://${state.listening.hostname}:${state.listening.port}`;
  const addresses = [
    ...(state.container ? [] : [{ label: `Same computer as ${session.server.name}`, url: local }]),
    ...serverAddresses(state),
  ];
  const [address, setAddress] = useState(addresses[0]?.url ?? local);
  const { hostname, port, protocol } = new URL(address);
  const secure = protocol === "https:";
  const settings = credentials
    ? [
        ["Host", hostname],
        ["Port", port || (secure ? "443" : "80")],
        ["Use SSL", secure ? "On" : "Off"],
        ["URL Base", "/transmission/"],
        ["Username", credentials.userName],
        ["Password", credentials.password],
      ]
    : [];

  return (
    <Dialog
      onOpenChange={(_open, { reason }) => {
        if (!form.isSubmitting && (credentials === null || reason === "close-press")) {
          close();
        }
      }}
      open
    >
      <DialogContent className={dialogClass}>
        <DialogHeader>
          <DialogTitle
            className="outline-none"
            ref={credentials ? focusHeading : undefined}
            tabIndex={-1}
          >
            {credentials ? "Connection ready" : "Connect Sonarr or Radarr"}
          </DialogTitle>
          <DialogDescription>
            {credentials
              ? "In Sonarr or Radarr, open Settings → Download Clients, add a Transmission client and enter these values."
              : `Sonarr or Radarr sends its downloads to ${session.server.name} and imports them when they are complete. Create one connection for each application. Every Sonarr or Radarr connection manages the same torrents.`}
          </DialogDescription>
        </DialogHeader>
        {credentials ? (
          <div className="flex min-w-0 flex-col gap-3">
            <OptionSelect
              ariaLabel="Address the application connects to"
              className="w-full"
              disabled={false}
              onValueChange={setAddress}
              options={addresses.map((item) => ({
                label: `${item.label} · ${item.url}`,
                value: item.url,
              }))}
              value={address}
            />
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1.5 text-[12px]">
              {settings.map(([name, value]) => (
                <div className="contents" key={name}>
                  <dt className="text-muted-foreground">{name}</dt>
                  <dd>
                    <code className={originCode}>{value}</code>
                  </dd>
                </div>
              ))}
            </dl>
            <p className={muted}>
              The password cannot be shown again after you close this window. It works until you
              revoke this connection.
            </p>
            {state.container ? (
              <p className={muted}>
                <strong>From another container:</strong> on the same Docker network, use the name of
                Tofu&apos;s container as the host and {state.listening.port} as the port.
              </p>
            ) : (
              <p className={muted}>
                <strong>From Docker or another computer:</strong> 127.0.0.1 does not reach Tofu
                there, and host.docker.internal is refused. Turn on local network sharing above and
                choose this server&apos;s network address with SSL. The application must trust
                Tofu&apos;s certificate, or have certificate validation disabled for local
                addresses.
              </p>
            )}
            <p className={muted}>
              <strong>Folders:</strong> the application must be able to open Tofu&apos;s download
              folder. If it sees that folder under another path, add a Remote Path Mapping in its
              Download Clients settings: the same host, Tofu&apos;s folder as the remote path, and
              the application&apos;s folder as the local path.
            </p>
            {copied ? (
              <p className={statusLine} role="status">
                The password is copied.
              </p>
            ) : null}
          </div>
        ) : (
          <Form
            className="flex flex-col gap-4"
            id="downloader-form"
            of={form}
            onSubmit={async (input) => {
              setError(null);
              const { data, error: failure } = await api.access.downloaders.post(input);
              if (failure) {
                setError(errorMessage(failure, "Unable to create the connection"));
                return;
              }
              setCredentials({ password: data.password, userName: input.userName });
              await onCreated();
            }}
          >
            <TextField
              autoCapitalize="none"
              autoComplete="off"
              description="Tofu creates the password."
              field={{ ...userNameField }}
              id="downloader-user-name"
              label="User name"
              maxLength={64}
              spellCheck={false}
            />
            <Label
              className="border-border [&_small]:text-muted-foreground cursor-pointer items-start gap-2.5 rounded-[8px] border p-3 leading-normal font-normal [&_small]:text-[10px] [&_strong]:text-[12px] [&_strong]:font-[550] [&>span]:flex [&>span]:flex-col [&>span]:gap-[3px]"
              htmlFor="downloader-delete-files"
            >
              <Checkbox
                checked={deleteField.input ?? false}
                disabled={!session.caller.canDeleteFiles}
                id="downloader-delete-files"
                onCheckedChange={(checked) => deleteField.onChange(checked === true)}
              />
              <span>
                <strong>Allow deleting files after import</strong>
                <small>
                  {session.caller.canDeleteFiles
                    ? "Sonarr and Radarr remove a torrent with its files after import. This covers only torrents they added. Without it, those torrents stay in Tofu."
                    : "You can grant only permissions you hold."}
                </small>
              </span>
            </Label>
          </Form>
        )}
        <ErrorAlert message={error ?? getDeepError(form)} />
        <DialogFooter>
          {credentials ? (
            <>
              <Button
                onClick={async () => {
                  try {
                    await copyText(credentials.password);
                    setError(null);
                    setCopied(true);
                  } catch {
                    setError("Clipboard unavailable. Select and copy the password above.");
                  }
                }}
                variant="outline"
              >
                Copy password
              </Button>
              <Button onClick={close}>Done</Button>
            </>
          ) : (
            <>
              <Button disabled={form.isSubmitting} onClick={close} variant="ghost">
                Cancel
              </Button>
              <Button
                disabled={form.isSubmitting || !userNameField.input?.trim()}
                form="downloader-form"
                type="submit"
              >
                {form.isSubmitting ? "Connecting…" : "Create connection"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
