import { Form, getDeepError, useField, useForm } from "@formisch/react";
import { defineRoute } from "@teyik0/furin";
import { useCallback, useRef, useState } from "react";
import * as v from "valibot";

import { pairSchema } from "../../../api/modules/access/model";
import { Alert, AlertDescription, AlertTitle } from "../../../components/ui/alert";
import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "../../../components/ui/field";
import { Input } from "../../../components/ui/input";
import { randomId } from "../../../lib/browser";
import { api } from "../../../lib/client";
import { errorMessage } from "../../../lib/errors";

export const route = defineRoute("/(login)/pair/")
  .config({ mode: "ssr" })
  .loader(async () => {
    const { instance } = await import("../../../api/lib/instance");
    return {
      codeSource: instance.container
        ? "Enter the code printed in this container's log, or an invitation code you received."
        : "Enter the invitation code you received.",
      container: instance.container,
      scheme: instance.profile === "release" ? "tofu" : "tofu-dev",
    };
  })
  .head(() => ({
    meta: [
      { title: "Connect to a Tofu server" },
      { content: "noindex", name: "robots" },
      { content: "no-referrer", name: "referrer" },
    ],
  }))
  .page(({ codeSource, container, scheme }) => {
    const form = useForm({
      initialInput: { code: "", label: "", secret: undefined },
      schema: v.pipe(
        v.object({
          code: pairSchema.entries.code,
          label: v.pipe(v.string(), v.trim(), pairSchema.entries.label),
          secret: pairSchema.entries.secret,
        }),
        v.check(
          (input) => Boolean(input.secret || input.code?.trim()),
          "Enter the invitation code.",
        ),
      ),
    });
    const labelField = useField(form, { path: ["label"] });
    const codeField = useField(form, { path: ["code"] });
    const { input: label = "", onChange: setLabel } = labelField;
    const { input: code = "", onChange: setCode } = codeField;
    const [preview, setPreview] = useState<Preview | null>(null);
    const [ready, setReady] = useState(false);
    const { input: secret, onChange: setSecret } = useField(form, { path: ["secret"] });
    const [desktop, setDesktop] = useState(false);
    const [busy, setBusy] = useState(false);
    const [invalid, setInvalid] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const invitation = useRef<{ nonce: string; secret?: string; until: number } | null>(null);

    const bootstrap = useCallback(
      (node: HTMLDivElement | null) => {
        if (!node) {
          return;
        }
        let active = true;
        // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Bootstrap preserves the one-time invitation through reloads, optional storage and preview failures.
        const load = async () => {
          if (!invitation.current) {
            const fragment = new URLSearchParams(window.location.hash.slice(1));
            if (window.location.hash) {
              window.history.replaceState(null, "", window.location.pathname);
            }
            let stored: { secret?: unknown; until?: unknown } | null = null;
            try {
              stored = JSON.parse(sessionStorage.getItem("tofu-invitation") ?? "null");
            } catch {
              // An invitation can still be used from memory when storage is unavailable.
            }
            const navigation = performance.getEntriesByType("navigation")[0] as
              PerformanceNavigationTiming | undefined;
            const restored =
              ["reload", "back_forward"].includes(navigation?.type ?? "") &&
              typeof stored?.secret === "string" &&
              typeof stored.until === "number" &&
              stored.until > Date.now();
            const value = fragment.get("i") || (restored ? String(stored?.secret) : undefined);
            invitation.current = {
              nonce: randomId().replaceAll("-", ""),
              secret: value,
              until:
                restored && stored?.secret === value
                  ? Number(stored?.until)
                  : Date.now() + 15 * 60_000,
            };
            try {
              if (value) {
                sessionStorage.setItem("tofu-invitation", JSON.stringify(invitation.current));
              } else {
                sessionStorage.removeItem("tofu-invitation");
              }
            } catch {
              // Storage is optional; the current page retains the invitation.
            }
          }
          const pending = invitation.current;
          setSecret(pending.secret);
          const agent = navigator.userAgent;
          const browser = browsers.find(([name]) => agent.includes(name))?.[1] ?? "Browser";
          const system = systems.find(([name]) => agent.includes(name))?.[1] ?? "this device";
          setLabel(`${browser} on ${system}`);
          setDesktop(!["iPhone", "iPad", "Android"].some((name) => agent.includes(name)));
          if (!pending.secret) {
            setReady(true);
            return;
          }
          try {
            const { data, error: failure } = await sendPair({
              kind: "browser",
              label: "preview",
              nonce: pending.nonce,
              preview: true,
              secret: pending.secret,
            });
            if (!active) {
              return;
            }
            if (failure) {
              if (failure.status === 401 || failure.status === 410) {
                setInvalid(true);
                try {
                  sessionStorage.removeItem("tofu-invitation");
                } catch {
                  // Storage is optional.
                }
              }
              setError(errorMessage(failure, "This invitation cannot be used."));
              return;
            }
            if ("role" in data) {
              setPreview(data);
              pending.until = Math.min(pending.until, data.expiresAt);
              try {
                sessionStorage.setItem("tofu-invitation", JSON.stringify(pending));
              } catch {
                // Storage is optional.
              }
            }
          } catch {
            if (active) {
              setError(
                "Tofu could not reach this server. Check your connection and reload this page.",
              );
            }
          } finally {
            if (active) {
              setReady(true);
            }
          }
        };
        void load();
        return () => {
          active = false;
        };
      },
      [setLabel, setSecret],
    );

    const focusError = useCallback(
      (node: HTMLDivElement | null) => {
        if (error) {
          node?.focus();
        }
      },
      [error],
    );

    let intro = "Checking your invitation…";
    if (preview) {
      intro = `You've been invited to connect to ${preview.server.name}.`;
    } else if (ready && !secret) {
      intro = codeSource;
    }
    return (
      <div className="flex flex-col gap-6" ref={bootstrap}>
        <div>
          <p className="text-muted-foreground text-xs">1. Invitation · 2. Open your library</p>
          <h1 className="mt-4 text-2xl font-semibold tracking-tight">A library, within reach.</h1>
          <p className="text-muted-foreground mt-2 text-sm">{intro}</p>
        </div>
        {preview ? (
          <Alert>
            <div className="flex flex-col gap-2">
              <AlertTitle>{preview.server.name}</AlertTitle>
              <p>{roles[preview.role].label}</p>
            </div>
            <AlertDescription className="flex flex-col gap-3">
              <Badge variant="outline">
                Expires at {new Date(preview.expiresAt).toLocaleTimeString()}
              </Badge>
              <ul className="flex list-disc flex-col gap-2 pl-4 text-sm">
                {roles[preview.role].allowed.map((item) => (
                  <li key={item}>{item}</li>
                ))}
                {preview.canDeleteFiles ? <li>Delete downloaded files</li> : null}
              </ul>
              <p className="text-muted-foreground text-xs">{roles[preview.role].denied}</p>
            </AlertDescription>
          </Alert>
        ) : null}
        <Form
          aria-busy={busy || !ready}
          of={form}
          onSubmit={async () => {
            if (!invitation.current || busy || invalid || !ready) {
              return;
            }
            setError(null);
            setBusy(true);
            try {
              const { error: failure } = await sendPair({
                code: secret ? undefined : code.trim(),
                kind: "browser",
                label: label.trim(),
                nonce: invitation.current.nonce,
                secret,
              });
              if (!failure || [401, 410].includes(failure.status)) {
                try {
                  sessionStorage.removeItem("tofu-invitation");
                } catch {
                  // Storage is optional.
                }
              }
              if (failure) {
                setError(errorMessage(failure, "This invitation cannot be used."));
                return;
              }
              window.location.replace(desktop ? "/" : "/session-transfer");
            } catch {
              setError(
                "The connection was interrupted. Try again; this invitation is not used twice.",
              );
            } finally {
              setBusy(false);
            }
          }}
        >
          <FieldGroup>
            {ready && !secret ? (
              <Field data-invalid={Boolean(codeField.errors)}>
                <FieldLabel htmlFor="pair-code">Invitation code</FieldLabel>
                <Input
                  {...codeField.props}
                  aria-invalid={Boolean(codeField.errors)}
                  autoCapitalize="characters"
                  autoComplete="one-time-code"
                  id="pair-code"
                  maxLength={32}
                  onChange={(event) => setCode(event.target.value)}
                  placeholder="ABCDE-FGHJK"
                  spellCheck={false}
                  value={code}
                />
              </Field>
            ) : null}
            <Field data-invalid={Boolean(labelField.errors)}>
              <FieldLabel htmlFor="pair-label">Name this device</FieldLabel>
              <Input
                {...labelField.props}
                aria-describedby="pair-label-note"
                aria-invalid={Boolean(labelField.errors)}
                autoComplete="off"
                id="pair-label"
                maxLength={64}
                onChange={(event) => setLabel(event.target.value)}
                value={label}
              />
              <FieldDescription id="pair-label-note">
                Shown to the server owner in Authorized devices.
              </FieldDescription>
            </Field>
            {error || getDeepError(form) ? (
              <Alert ref={focusError} tabIndex={-1} variant="destructive">
                <AlertDescription>{error ?? getDeepError(form)}</AlertDescription>
              </Alert>
            ) : null}
            <Button disabled={!ready || busy || invalid} type="submit">
              {busy ? "Connecting…" : "Continue in this browser"}
            </Button>
            {desktop && secret ? (
              <Button
                disabled={busy || invalid || !ready}
                onClick={() => {
                  const target = new URL(`${scheme}://pair`);
                  target.searchParams.set("server", window.location.origin);
                  window.location.href = `${target.href}#i=${encodeURIComponent(secret)}`;
                  setNotice(
                    "If Tofu did not open, install the Tofu app or continue in this browser.",
                  );
                }}
                variant="outline"
              >
                Open in Tofu
              </Button>
            ) : null}
            {notice ? (
              <p className="text-muted-foreground text-xs" role="status">
                {notice}
              </p>
            ) : null}
          </FieldGroup>
        </Form>
        <Conditions container={container} />
      </div>
    );
  });

function Conditions({ container }: { container: boolean }) {
  return (
    <p className="text-muted-foreground text-xs">
      {container ? (
        <>
          The code that makes this browser an owner is in the output of <code>docker logs</code>. It
          works once, for one hour; restart the container for a new one. An invitation also works
          once, and its playback does not update the owner&apos;s AniList account.
        </>
      ) : (
        "This invitation works once. Choose where you want to use it. Your playback does not update the owner's AniList account."
      )}
    </p>
  );
}

type Preview = Extract<
  NonNullable<Awaited<ReturnType<typeof api.auth.pair.post>>["data"]>,
  { role: unknown }
>;

const browsers: [string, string][] = [
  ["Edg/", "Edge"],
  ["Firefox/", "Firefox"],
  ["Chrome/", "Chrome"],
  ["Safari/", "Safari"],
];
const systems: [string, string][] = [
  ["iPhone", "iPhone"],
  ["iPad", "iPad"],
  ["Android", "Android"],
  ["Mac OS X", "Mac"],
  ["Windows", "Windows"],
  ["Linux", "Linux"],
];

const roles = {
  administration: {
    allowed: ["Browse the library and play videos", "Manage downloads, settings and devices"],
    denied: "No host folders or apps on the server computer",
    label: "Administration access",
  },
  management: {
    allowed: ["Browse the library and play videos", "Add, pause and resume downloads"],
    denied: "No server settings or device management",
    label: "Management access",
  },
  owner: {
    allowed: ["Everything on this server, including its folders and files"],
    denied: "Give owner access only to people you trust with them",
    label: "Owner access",
  },
  playback: {
    allowed: ["Browse the library and play videos", "Save progress in your own profile"],
    denied: "No downloads, deletion or server settings",
    label: "Playback access",
  },
};

async function sendPair(payload: Parameters<typeof api.auth.pair.post>[0]) {
  // Keep the nonce across transport retries so a lost response cannot pair another device.
  for (let attempt = 0; ; attempt += 1) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: A retry waits for the previous transport attempt to fail.
      return await api.auth.pair.post(payload);
    } catch (error) {
      if (attempt === 2) {
        throw error;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
    }
  }
}
