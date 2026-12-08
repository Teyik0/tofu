import { Form, getDeepError, getInput, useField, useForm } from "@formisch/react";
import { LoaderCircleIcon, PencilIcon, PlusIcon, ServerIcon, Trash2Icon } from "lucide-react";
import { useCallback, useState } from "react";
import { boolean, object } from "valibot";

import type { TransmissionServer } from "../../../api/modules/transmission/model";
import { transmissionServerSchema } from "../../../api/modules/transmission/model";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../../components/ui/alert-dialog";
import { Button } from "../../../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "../../../components/ui/field";
import { Switch } from "../../../components/ui/switch";
import { useMountedLoad } from "../../../hooks/use-mounted-load";
import { api } from "../../../lib/client";
import { errorMessage } from "../../../lib/errors";
import {
  actions,
  dialogClass,
  ErrorAlert,
  header,
  list,
  muted,
  originCode,
  row,
  rowBody,
  rowIcon,
  TextField,
} from "./-server-addresses";

/** Transmission RPC daemons controlled from this server, configured by its administrators. */
export function TransmissionServers() {
  const [servers, setServers] = useState<TransmissionServer[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<TransmissionServer | "new" | null>(null);
  const [confirm, setConfirm] = useState<TransmissionServer | null>(null);

  const read = useCallback(async (signal?: AbortSignal) => {
    const response = signal
      ? await api.transmission.servers.get({ fetch: { signal } })
      : await api.transmission.servers.get();
    if (response.error) {
      setError(errorMessage(response.error, "Unable to read Transmission servers"));
      return;
    }
    setError(null);
    setServers(response.data);
  }, []);

  const attach = useMountedLoad<HTMLElement>([], (signal) => read(signal));

  const test = async (server: TransmissionServer) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    const { data, error: failure } = await api.transmission.servers({ id: server.id }).state.get();
    setBusy(false);
    if (failure) {
      setError(`${server.name}: ${errorMessage(failure, "Transmission could not be reached")}`);
      return;
    }
    setNotice(
      `${server.name}: Transmission ${data.session.version}, ${data.session.torrentCount} torrent(s)`,
    );
  };

  const remove = async (server: TransmissionServer) => {
    setBusy(true);
    const { error: failure } = await api.transmission.servers({ id: server.id }).delete();
    setBusy(false);
    setConfirm(null);
    if (failure) {
      setError(errorMessage(failure, "Unable to delete this Transmission server"));
      return;
    }
    await read();
  };

  return (
    <section
      aria-labelledby="transmission-servers-title"
      className="flex flex-col gap-2.5"
      ref={attach}
    >
      <div className={header}>
        <h3 id="transmission-servers-title">Transmission</h3>
        <Button
          disabled={busy}
          onClick={() => {
            setError(null);
            setNotice(null);
            setEditing("new");
          }}
          size="sm"
          type="button"
          variant="outline"
        >
          <PlusIcon data-icon="inline-start" />
          Add server
        </Button>
      </div>
      <p className={muted}>
        Manage torrents running on a transmission-daemon through its RPC interface. Files stay on
        the daemon host; this server only reads and controls them.
      </p>
      <ErrorAlert message={error} />
      {notice === null ? null : (
        <p className={muted} role="status">
          {notice}
        </p>
      )}
      {servers === null ? (
        <p className={muted}>Loading Transmission servers…</p>
      ) : servers.length === 0 ? (
        <p className={muted}>No Transmission server configured.</p>
      ) : (
        <div className={list}>
          {servers.map((server) => (
            <div className={row} key={server.id}>
              <span className={rowIcon}>
                <ServerIcon aria-hidden="true" />
              </span>
              <div className={rowBody}>
                <strong>{server.name}</strong>
                <code className={originCode}>
                  {server.origin}
                  {server.rpcPath}
                </code>
                <p>
                  {server.enabled ? "Enabled" : "Disabled"}
                  {server.username ? ` · ${server.username}` : ""}
                  {server.hasPassword ? " · password stored" : ""}
                </p>
              </div>
              <div className={actions}>
                <Button
                  disabled={busy}
                  onClick={() => void test(server)}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  Test
                </Button>
                <Button
                  aria-label={`Edit ${server.name}`}
                  disabled={busy}
                  onClick={() => setEditing(server)}
                  size="icon-sm"
                  type="button"
                  variant="ghost"
                >
                  <PencilIcon className="size-3.5" />
                </Button>
                <Button
                  aria-label={`Delete ${server.name}`}
                  disabled={busy}
                  onClick={() => setConfirm(server)}
                  size="icon-sm"
                  type="button"
                  variant="ghost"
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
      {editing === null ? null : (
        <ServerDialog
          close={() => setEditing(null)}
          refresh={read}
          server={editing === "new" ? null : editing}
        />
      )}
      {confirm === null ? null : (
        <AlertDialog onOpenChange={(open) => !open && setConfirm(null)} open>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Remove {confirm.name}?</AlertDialogTitle>
              <AlertDialogDescription>
                Tofu forgets this RPC address and its stored credentials. Torrents and files on the
                daemon are untouched.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
              <Button
                disabled={busy}
                onClick={() => void remove(confirm)}
                type="button"
                variant="destructive"
              >
                Remove server
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </section>
  );
}

const serverFormSchema = object({
  ...transmissionServerSchema.entries,
  clearPassword: boolean(),
});

function ServerDialog({
  close,
  refresh,
  server,
}: {
  close: () => void;
  refresh: () => Promise<void>;
  server: TransmissionServer | null;
}) {
  const [error, setError] = useState<string | null>(null);
  const form = useForm({
    initialInput: {
      clearPassword: false,
      enabled: server?.enabled ?? true,
      name: server?.name ?? "Transmission",
      origin: server?.origin ?? "",
      password: "",
      rpcPath: server?.rpcPath ?? "/transmission/rpc",
      username: server?.username ?? "",
    },
    schema: serverFormSchema,
  });
  const name = useField(form, { path: ["name"] });
  const origin = useField(form, { path: ["origin"] });
  const rpcPath = useField(form, { path: ["rpcPath"] });
  const username = useField(form, { path: ["username"] });
  const password = useField(form, { path: ["password"] });
  const clearPassword = useField(form, { path: ["clearPassword"] });
  const enabled = useField(form, { path: ["enabled"] });
  const failure = getDeepError(form) ?? error;

  const submit = async () => {
    setError(null);
    const input = getInput(form);
    const body = {
      enabled: input.enabled,
      name: (input.name ?? "").trim(),
      origin: (input.origin ?? "").trim(),
      password: input.clearPassword ? null : input.password || undefined,
      rpcPath: (input.rpcPath ?? "").trim(),
      username: (input.username ?? "").trim() || null,
    };
    const { error: rejected } =
      server === null
        ? await api.transmission.servers.post(body)
        : await api.transmission.servers({ id: server.id }).put(body);
    if (rejected) {
      setError(errorMessage(rejected, "Unable to save this Transmission server"));
      return;
    }
    await refresh();
    close();
  };

  return (
    <Dialog onOpenChange={(open) => !open && close()} open>
      <DialogContent className={dialogClass}>
        <DialogHeader>
          <DialogTitle>
            {server === null ? "Add a Transmission server" : `Edit ${server.name}`}
          </DialogTitle>
          <DialogDescription>
            Point this at the daemon's RPC endpoint. Credentials are stored in this server's data
            directory.
          </DialogDescription>
        </DialogHeader>
        <Form of={form} onSubmit={submit}>
          <ErrorAlert message={failure} />
          <FieldGroup>
            <TextField field={name} id="transmission-name" label="Name" />
            <TextField
              description="Scheme, host and port, without the RPC path."
              field={origin}
              id="transmission-origin"
              label="Origin"
              placeholder="http://192.0.2.10:9091"
            />
            <TextField
              field={rpcPath}
              id="transmission-rpc-path"
              label="RPC path"
              placeholder="/transmission/rpc"
            />
            <TextField
              autoComplete="username"
              field={username}
              id="transmission-username"
              label="Username (optional)"
            />
            <TextField
              autoComplete="current-password"
              disabled={clearPassword.input === true}
              field={password}
              id="transmission-password"
              label="Password (optional)"
              placeholder={server?.hasPassword ? "Leave blank to keep the stored password" : ""}
              type="password"
            />
            {server?.hasPassword ? (
              <Field orientation="horizontal">
                <Switch
                  checked={clearPassword.input === true}
                  id="transmission-clear-password"
                  onCheckedChange={(value) => {
                    clearPassword.onChange(value === true);
                    if (value === true) {
                      password.onChange("");
                    }
                  }}
                />
                <FieldLabel htmlFor="transmission-clear-password">
                  Clear the stored password
                </FieldLabel>
              </Field>
            ) : null}
            <Field orientation="horizontal">
              <Switch
                checked={enabled.input === true}
                id="transmission-enabled"
                onCheckedChange={(value) => enabled.onChange(value === true)}
              />
              <FieldLabel htmlFor="transmission-enabled">Enabled</FieldLabel>
            </Field>
          </FieldGroup>
          <DialogFooter className="mt-6">
            <Button disabled={form.isSubmitting} onClick={close} type="button" variant="ghost">
              Cancel
            </Button>
            <Button disabled={form.isSubmitting} type="submit">
              {form.isSubmitting ? (
                <LoaderCircleIcon className="animate-spin" data-icon="inline-start" />
              ) : null}
              {form.isSubmitting ? "Saving…" : "Save server"}
            </Button>
          </DialogFooter>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
