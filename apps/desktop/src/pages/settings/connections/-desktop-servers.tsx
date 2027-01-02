"use no memo";

import { Form, getDeepError, useField, useForm } from "@formisch/react";
import { cn } from "cn";
import { PlusIcon, ServerIcon } from "lucide-react";
import { useCallback, useState } from "react";
import * as v from "valibot";

import type { NativeServerAction } from "../../../api/modules/remote-servers/model";
import { nativeServerActionSchema } from "../../../api/modules/remote-servers/model";
import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "../../../components/ui/field";
import { Switch } from "../../../components/ui/switch";
import { Textarea } from "../../../components/ui/textarea";
import { api } from "../../../lib/client";
import { errorMessage } from "../../../lib/errors";
import { dialogClass, ErrorAlert, muted, oliveIcon, TextField } from "./-server-addresses";

const row = "flex flex-wrap items-center gap-3 px-5 py-[17px] not-first:border-t max-[621px]:p-3.5";

type DesktopServersState = NonNullable<Awaited<ReturnType<typeof api.desktop.servers.get>>["data"]>;

/** Native workspace credentials stay in the host keyring; browsers receive catalog metadata only. */
export function DesktopServers() {
  const form = useForm({
    initialInput: {
      address: "",
      alias: "",
      code: "",
      editing: null,
      label: "Tofu desktop",
      origins: "",
      temporary: false,
    },
    schema: v.pipe(
      v.object({
        address: nativeServerActionSchema.entries.address,
        alias: nativeServerActionSchema.entries.alias,
        code: nativeServerActionSchema.entries.code,
        editing: v.nullable(v.string()),
        label: nativeServerActionSchema.entries.label,
        origins: nativeServerActionSchema.entries.origins,
        temporary: nativeServerActionSchema.entries.temporary,
      }),
      v.check(
        (input) => input.editing !== "new" || Boolean(input.address?.trim()),
        "Enter a server address or invitation link",
      ),
      v.check(
        (input) => input.editing !== "new" || Boolean(input.label?.trim()),
        "Enter a name for this device",
      ),
      v.check(
        (input) => !input.editing || input.editing === "new" || Boolean(input.origins?.trim()),
        "Enter at least one HTTPS address",
      ),
    ),
  });
  const addressField = useField(form, { path: ["address"] });
  const codeField = useField(form, { path: ["code"] });
  const labelField = useField(form, { path: ["label"] });
  const { input: temporary = false, onChange: setTemporary } = useField(form, {
    path: ["temporary"],
  });
  const aliasField = useField(form, { path: ["alias"] });
  const originsField = useField(form, { path: ["origins"] });
  const { onChange: setAddress } = addressField;
  const [state, setState] = useState<DesktopServersState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { input: editing = null, onChange: setEditing } = useField(form, { path: ["editing"] });
  const [confirm, setConfirm] = useState<NativeServerAction | null>(null);
  const loadCatalog = useCallback(
    (node: HTMLElement | null) => {
      if (node === null) {
        return;
      }
      const invitation = new URLSearchParams(window.location.hash.slice(1)).get("invitation");
      if (invitation) {
        setAddress(invitation);
        setEditing("new");
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}${window.location.search}`,
        );
      }
      const read = async () => {
        const { data, error: failure } = await api.desktop.servers.get();
        if (failure) {
          setError(errorMessage(failure, "Unable to read desktop servers"));
          return;
        }
        setState(data);
      };
      void read();
    },
    [setAddress, setEditing],
  );

  const perform = async (input: NativeServerAction) => {
    setBusy(true);
    setError(null);
    try {
      const { data, error: failure } = await api.desktop.servers.post(input);
      if (failure) {
        setError(errorMessage(failure, "Unable to change the desktop server"));
        const catalog = await api.desktop.servers.get();
        if (!catalog.error) {
          setState(catalog.data);
        }
        return;
      }
      setState(data);
      if (input.action === "pair" || input.action === "save-server") {
        setEditing(null);
        codeField.onChange("");
        setAddress("");
      }
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };

  return (
    <section
      aria-labelledby="desktop-servers-title"
      className="flex flex-col gap-2.5"
      ref={loadCatalog}
    >
      <div className="flex items-center justify-between gap-3 max-[621px]:[&_button]:min-h-11">
        <h3 className="text-muted-foreground text-[12px] font-medium" id="desktop-servers-title">
          Desktop workspaces
        </h3>
        <Button
          disabled={busy}
          onClick={() => {
            setAddress("");
            codeField.onChange("");
            setEditing("new");
          }}
          size="sm"
          variant="outline"
        >
          <PlusIcon /> Add a server
        </Button>
      </div>
      <p className={muted}>
        Choose another server to open in this app. Each workspace keeps its own library and
        settings. Linked libraries below supply media to your personal AniList instead.
      </p>
      <div className="overflow-hidden rounded-[14px] border">
        {state?.servers.map((server) => (
          <div className={row} key={server.serverId}>
            <ServerIcon aria-hidden="true" className={oliveIcon} />
            <div className="min-w-0 flex-[1_1_160px] wrap-anywhere [&_p]:mt-1 [&>strong]:text-[13px] [&>strong]:font-[550]">
              <strong>{server.alias || server.name}</strong>
              <p className={muted}>{server.origins[0]}</p>
              <Badge variant="outline">{server.status}</Badge>
              {server.temporary ? <span className={muted}> Until Tofu quits</span> : null}
            </div>
            <div className="flex basis-full flex-wrap items-center gap-2.5 pl-[31px] max-[621px]:[&_button]:min-h-11">
              {(
                [
                  ["Open", "outline", () => void perform({ action: "open", id: server.serverId })],
                  [
                    "Reconnect",
                    "ghost",
                    () => void perform({ action: "reconnect", id: server.serverId }),
                  ],
                  [
                    "Details",
                    "ghost",
                    () => {
                      aliasField.onChange(server.alias);
                      originsField.onChange(server.origins.join("\n"));
                      setEditing(server.serverId);
                    },
                  ],
                  [
                    "Disconnect",
                    "ghost",
                    () => setConfirm({ action: "disconnect", id: server.serverId }),
                  ],
                  ["Forget", "ghost", () => setConfirm({ action: "forget", id: server.serverId })],
                ] as const
              ).map(([text, variant, onClick]) => (
                <Button disabled={busy} key={text} onClick={onClick} size="sm" variant={variant}>
                  {text}
                </Button>
              ))}
            </div>
          </div>
        ))}
        {state?.servers.length === 0 ? (
          <p className={cn(row, muted)}>No remote desktop workspaces saved on this computer.</p>
        ) : null}
      </div>
      <ErrorAlert message={error ?? getDeepError(form)} />
      {state?.message ? (
        <p className={muted} role="status">
          {state.message}
        </p>
      ) : null}
      <Dialog
        onOpenChange={(open) => {
          if (!(open || busy)) {
            setEditing(null);
          }
        }}
        open={editing !== null}
      >
        <DialogContent className={dialogClass}>
          <DialogHeader>
            <DialogTitle>
              {editing === "new" ? "Add a desktop workspace" : "Server details"}
            </DialogTitle>
            <DialogDescription>
              Saved on this computer. Remote downloads and accounts stay on their server.
            </DialogDescription>
          </DialogHeader>
          <Form
            className="flex flex-col gap-4"
            of={form}
            onSubmit={async (input) => {
              await perform(
                editing === "new"
                  ? {
                      action: "pair",
                      address: input.address,
                      code: input.code,
                      label: input.label,
                      temporary: input.temporary,
                    }
                  : {
                      action: "save-server",
                      alias: input.alias,
                      id: editing ?? undefined,
                      origins: input.origins,
                    },
              );
            }}
          >
            {editing === "new" ? (
              <>
                <Button
                  disabled={busy}
                  onClick={() => void perform({ action: "discover" })}
                  type="button"
                  variant="outline"
                >
                  Find local servers
                </Button>
                {state?.discovered.map((server) => (
                  <Button
                    key={server.address}
                    onClick={() => setAddress(server.address)}
                    type="button"
                    variant="ghost"
                  >
                    {server.name} · {server.address}
                  </Button>
                ))}
                <TextField
                  autoComplete="off"
                  field={{ ...addressField }}
                  id="desktop-address"
                  label="Server address or invitation link"
                  placeholder="https://home.example.ts.net/pair#…"
                  required
                />
                <TextField
                  autoComplete="off"
                  description="Leave empty when using a complete invitation link."
                  field={{ ...codeField }}
                  id="desktop-code"
                  label="Invitation code"
                  maxLength={32}
                />
                <TextField
                  field={{ ...labelField }}
                  id="desktop-label"
                  label="Name for this device"
                  maxLength={64}
                  required
                />
                <Field orientation="horizontal">
                  <FieldLabel htmlFor="desktop-temporary">
                    Keep this connection only until Tofu quits
                  </FieldLabel>
                  <Switch
                    checked={temporary}
                    id="desktop-temporary"
                    onCheckedChange={setTemporary}
                  />
                </Field>
                <p className={muted}>
                  A private Tailscale address needs a network route on this computer. A Tofu
                  invitation is also required.
                </p>
              </>
            ) : (
              <>
                <TextField
                  field={{ ...aliasField }}
                  id="desktop-alias"
                  label="Name on this computer"
                  maxLength={64}
                />
                <Field data-invalid={Boolean(originsField.errors)}>
                  <FieldLabel htmlFor="desktop-origins">HTTPS addresses, one per line</FieldLabel>
                  <Textarea
                    {...originsField.props}
                    aria-invalid={Boolean(originsField.errors)}
                    id="desktop-origins"
                    onChange={(event) => originsField.onChange(event.target.value)}
                    required
                    value={originsField.input ?? ""}
                  />
                  <FieldDescription>
                    Each address must verify the saved server identity.
                  </FieldDescription>
                </Field>
              </>
            )}
            <ErrorAlert message={error ?? getDeepError(form)} />
            <DialogFooter>
              <Button disabled={busy} type="submit">
                {busy ? "Working…" : editing === "new" ? "Connect to server" : "Save details"}
              </Button>
            </DialogFooter>
          </Form>
        </DialogContent>
      </Dialog>
      <Dialog
        onOpenChange={(open) => {
          if (!(open || busy)) {
            setConfirm(null);
          }
        }}
        open={confirm !== null}
      >
        <DialogContent className={dialogClass}>
          <DialogHeader>
            <DialogTitle>
              {confirm?.action === "forget" ? "Forget this server?" : "Disconnect this window?"}
            </DialogTitle>
            <DialogDescription>
              {confirm?.action === "forget"
                ? "Remove this server’s saved credentials, cookies and storage from this computer. Downloads on that server continue."
                : "Close this computer’s remote window. Downloads on the server continue."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button disabled={busy} onClick={() => setConfirm(null)} variant="outline">
              Cancel
            </Button>
            <Button
              disabled={busy}
              onClick={() => {
                if (confirm) {
                  void perform(confirm);
                }
              }}
            >
              {busy ? "Working…" : "Confirm"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
