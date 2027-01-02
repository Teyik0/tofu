"use no memo";

import { Form, getDeepError, useField, useForm } from "@formisch/react";
import { LibraryIcon, PlusIcon } from "lucide-react";
import { useCallback, useState } from "react";
import * as v from "valibot";

import { linkServerSchema } from "../../../api/modules/linked-libraries/model";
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
import { api } from "../../../lib/client";
import { errorMessage } from "../../../lib/errors";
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
  statusLine,
  TextField,
} from "./-server-addresses";

type LinkedServer = NonNullable<
  Awaited<ReturnType<(typeof api)["linked-libraries"]["get"]>>["data"]
>[number];

const stateLabels = {
  active: "Linked",
  "identity-changed": "Identity changed",
  revoked: "Access removed",
} as const;

/** Reads an invitation link (`https://server/pair#i=…`) or keeps a typed code. */
function parseInvitation(value: string) {
  const url = URL.parse(value.trim());
  const secret = url ? new URLSearchParams(url.hash.slice(1)).get("i") : null;
  return url && secret ? { address: url.origin, secret } : null;
}

/**
 * Other Tofu servers this one uses as playback sources for its own AniList. Each link holds an
 * invitation from that server; its owner can revoke it at any time.
 */
export function LinkedLibraries() {
  const form = useForm({
    initialInput: { address: "", invitation: "", label: "" },
    schema: v.pipe(
      v.object({
        address: v.string(),
        invitation: v.pipe(
          v.string(),
          v.trim(),
          v.minLength(1, "Enter an invitation link or code"),
        ),
        label: v.pipe(v.string(), v.trim()),
      }),
      v.transform((input) => {
        const parsedLink = parseInvitation(input.invitation);
        return {
          address: parsedLink?.address ?? input.address,
          code: parsedLink ? undefined : input.invitation,
          label: input.label || "Linked Tofu",
          secret: parsedLink?.secret,
        };
      }),
      v.check(
        (input) => v.is(linkServerSchema, input),
        "Enter a valid invitation and server address, with a device name of at most 64 characters",
      ),
    ),
  });
  const invitationField = useField(form, { path: ["invitation"] });
  const { input: invitation = "", onChange: setInvitation } = invitationField;
  const addressField = useField(form, { path: ["address"] });
  const { input: address = "", onChange: setAddress } = addressField;
  const labelField = useField(form, { path: ["label"] });
  const [links, setLinks] = useState<LinkedServer[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const reload = useCallback(async () => {
    const { data, error: failure } = await api["linked-libraries"].get();
    if (failure) {
      setError(errorMessage(failure, "Unable to read linked servers"));
      return;
    }
    setError(null);
    setLinks(data);
  }, []);
  const loadLinks = useCallback(
    (node: HTMLElement | null) => {
      if (node !== null) {
        void reload();
      }
    },
    [reload],
  );
  const parsed = parseInvitation(invitation);

  const link = async (input: Parameters<(typeof api)["linked-libraries"]["post"]>[0]) => {
    setBusy(true);
    setFormError(null);
    try {
      const { error: failure } = await api["linked-libraries"].post(input);
      if (failure) {
        setFormError(errorMessage(failure, "Unable to link this server"));
        return;
      }
      setAdding(false);
      setInvitation("");
      setAddress("");
      await reload();
    } finally {
      setBusy(false);
    }
  };

  const unlink = async (item: LinkedServer) => {
    const { data, error: failure } = await api["linked-libraries"]({ id: item.id }).delete();
    if (failure) {
      setError(errorMessage(failure, "Unable to remove this link"));
      return;
    }
    setNotice(
      data.revokedRemotely
        ? `${item.name} is no longer used.`
        : `Removed here. ${item.name} could not be reached; revoke this server's access on ${item.name}.`,
    );
    await reload();
  };

  return (
    <section aria-labelledby="linked-title" className="flex flex-col gap-2.5" ref={loadLinks}>
      <div className={header}>
        <h3 id="linked-title">Libraries from other servers</h3>
        <Button onClick={() => setAdding(true)} variant="outline">
          <PlusIcon data-icon="inline-start" />
          Link a server
        </Button>
      </div>
      <div className={list}>
        {links?.length ? (
          links.map((item) => (
            <div className={row} key={item.id}>
              <span aria-hidden="true" className={rowIcon}>
                <LibraryIcon />
              </span>
              <div className={rowBody}>
                <div className={rowTitle}>
                  <strong>{item.name}</strong>
                  <Badge variant={item.state === "active" ? "secondary" : "destructive"}>
                    {stateLabels[item.state]}
                  </Badge>
                </div>
                <code className={originCode}>{item.origin}</code>
                <p>
                  {item.state === "active"
                    ? "Episodes it holds can play from this server's AniList. Your AniList account stays here."
                    : item.state === "revoked"
                      ? `${item.name} removed access for this server. Ask for a new invitation.`
                      : "This address now answers as another server. Nothing is sent to it."}
                </p>
              </div>
              <Button onClick={() => void unlink(item)} variant="ghost">
                Remove
              </Button>
            </div>
          ))
        ) : (
          <div className={row}>
            <p className={muted}>
              {links === null
                ? "Loading linked servers…"
                : "Link another Tofu server to play the episodes it already has from your AniList library."}
            </p>
          </div>
        )}
      </div>
      <ErrorAlert message={error} />
      {notice ? (
        <p className={statusLine} role="status">
          {notice}
        </p>
      ) : null}
      <Dialog onOpenChange={setAdding} open={adding}>
        <DialogContent className={dialogClass}>
          <DialogHeader>
            <DialogTitle>Link a server</DialogTitle>
            <DialogDescription>
              Ask that server's owner for an invitation. Playback access is enough.
            </DialogDescription>
          </DialogHeader>
          <Form className="flex flex-col gap-4" id="linked-library-form" of={form} onSubmit={link}>
            <TextField
              autoComplete="off"
              field={{ ...invitationField }}
              id="linked-invitation"
              label="Invitation link or code"
              placeholder="https://home-nas.example.ts.net/pair#i=… or ABCDE-FGHJK"
            />
            {parsed ? null : (
              <TextField
                description="Needed only with a code."
                field={{ ...addressField }}
                id="linked-address"
                inputMode="url"
                label="Server address"
                placeholder="https://home-nas.example.ts.net"
              />
            )}
            <TextField
              field={{ ...labelField }}
              id="linked-label"
              label="Name shown on that server"
              maxLength={64}
              placeholder="Linked Tofu"
            />
          </Form>
          <ErrorAlert message={formError ?? getDeepError(form)} />
          <DialogFooter>
            <Button onClick={() => setAdding(false)} variant="ghost">
              Cancel
            </Button>
            <Button
              disabled={busy || !(parsed || (invitation.trim() && address.trim()))}
              form="linked-library-form"
              type="submit"
            >
              {busy ? "Linking…" : "Link server"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
