"use no memo";

import { Form, getDeepError, handleSubmit, useField, useForm } from "@formisch/react";
import { CheckIcon, ShieldCheckIcon, TriangleAlertIcon } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import * as v from "valibot";

import { connectionsUpdateSchema } from "../../../api/modules/access/model";
import { Alert, AlertDescription, AlertTitle } from "../../../components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../../components/ui/alert-dialog";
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
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "../../../components/ui/field";
import { Switch } from "../../../components/ui/switch";
import { Textarea } from "../../../components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../../../components/ui/toggle-group";
import { useMountedLoad } from "../../../hooks/use-mounted-load";
import { api } from "../../../lib/client";
import { errorMessage } from "../../../lib/errors";
import type { ServerSession } from "../../../state/workspace";
import {
  actions,
  ErrorAlert,
  header,
  list,
  muted,
  originCode,
  statusLine,
  TextField,
} from "./-server-addresses";
import type { ConnectionsState } from "./index";

const WHITESPACE = /\s+/u;
const exposures = ["lan", "tailscale", "proxy"] as const;
type Exposure = (typeof exposures)[number];
type TailscaleStatus = NonNullable<
  Awaited<ReturnType<typeof api.connections.tailscale.check.post>>["data"]
>;

const exposureLabels: { [Key in Exposure]: string } = {
  lan: "Local network",
  proxy: "Custom HTTPS",
  tailscale: "Tailscale",
};
const stateLabels: { [State in ConnectionsState["exposures"][Exposure]["state"]]: string } = {
  failed: "Needs attention",
  off: "Off",
  ready: "On",
  starting: "Starting",
};
const tailscaleTitles: { [State in TailscaleStatus["state"]]: string } = {
  available: "Tailscale is ready to serve Tofu",
  conflict: "Another service uses this Tailscale address",
  "https-disabled": "Tailscale HTTPS is off",
  "not-installed": "Tailscale is not installed",
  ready: "Private HTTPS is ready",
  "signed-out": "Tailscale is signed out",
};
const tailscaleGuidance: { [State in TailscaleStatus["state"]]: string } = {
  available: "Tailscale is ready. Apply to publish Tofu at this private HTTPS address.",
  conflict: "Tofu changes nothing that it did not create.",
  "https-disabled":
    "Turn on HTTPS certificates for your tailnet in the Tailscale admin console, then check again.",
  "not-installed": "Install Tailscale on this computer and sign in, then check again.",
  ready:
    "Devices on your Tailscale network can connect. Each device still needs a Tofu invitation.",
  "signed-out": "Open Tailscale on this computer and sign in, then check again.",
};

/**
 * Local network, Tailscale and custom HTTPS are independent connections to the same server.
 * Each is turned on or off separately with Apply. Embedded Tailscale's explicit Connect action
 * runs its enrollment and HTTPS consent flow, then turns on Tailscale sharing.
 */
export function NetworkAccess({
  state,
  session,
  onChanged,
}: {
  state: ConnectionsState;
  session: ServerSession;
  onChanged: () => Promise<void>;
}) {
  const active = state.config;
  const { owner } = session.capabilities;
  const initialExposure = exposures.find((key) => active[key].enabled) ?? "lan";
  const form = useForm({
    initialInput: {
      enabled: active[initialExposure].enabled,
      exposure: initialExposure,
      lanPort: String(active.lan.port),
      proxyOrigin: active.proxy.origin ?? "",
      tailscaleMode: active.tailscale.enabled ? active.tailscale.mode : "embedded",
      trustedProxies: active.proxy.trustedProxies.join("\n"),
    },
    schema: v.pipe(
      v.object({
        enabled: v.boolean(),
        exposure: connectionsUpdateSchema.entries.transport,
        lanPort: v.string(),
        proxyOrigin: v.string(),
        tailscaleMode: v.picklist(["embedded", "system"]),
        trustedProxies: v.string(),
      }),
      v.transform((input) => ({
        enabled: input.enabled,
        lanPort: input.exposure === "lan" ? Number(input.lanPort) : undefined,
        proxyOrigin: input.exposure === "proxy" ? input.proxyOrigin.trim() || null : undefined,
        tailscaleMode: input.exposure === "tailscale" ? input.tailscaleMode : undefined,
        transport: input.exposure,
        trustedProxies:
          owner && input.exposure === "proxy"
            ? input.trustedProxies
                .split(WHITESPACE)
                .map((value) => value.trim())
                .filter(Boolean)
            : undefined,
      })),
      v.check(
        (input) => v.is(connectionsUpdateSchema, input),
        "Enter valid connection settings, including a port from 1 to 65535 and valid trusted proxy IP addresses",
      ),
    ),
  });
  const { input: exposure = "lan", onChange: setExposure } = useField(form, {
    path: ["exposure"],
  });
  const { input: enabled = false, onChange: setEnabled } = useField(form, { path: ["enabled"] });
  const proxyOriginField = useField(form, { path: ["proxyOrigin"] });
  const trustedProxiesField = useField(form, { path: ["trustedProxies"] });
  const lanPortField = useField(form, { path: ["lanPort"] });
  const { input: tailscaleMode = "embedded", onChange: setTailscaleMode } = useField(form, {
    path: ["tailscaleMode"],
  });
  const proxyOrigin = proxyOriginField.input ?? "";
  const trustedProxies = trustedProxiesField.input ?? "";
  const [embedded, setEmbedded] = useState<NonNullable<
    Awaited<ReturnType<typeof api.connections.tailscale.embedded.get>>["data"]
  > | null>(null);
  const [tailscale, setTailscale] = useState<TailscaleStatus | null>(null);
  const [certificate, setCertificate] = useState<NonNullable<
    Awaited<ReturnType<typeof api.connections.certificate.get>>["data"]
  > | null>(null);
  const [showingCertificate, setShowingCertificate] = useState(false);
  const [certificateAction, setCertificateAction] = useState<"create" | "download" | "show" | null>(
    null,
  );
  const [checking, setChecking] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const requestedApproval = useRef(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const label = exposureLabels[exposure];
  const status = state.exposures[exposure];
  const dirty =
    enabled !== active[exposure].enabled ||
    (enabled &&
      ((exposure === "tailscale" &&
        tailscaleMode !== (active.tailscale.enabled ? active.tailscale.mode : "system")) ||
        (exposure === "proxy" &&
          (proxyOrigin.trim() !== (active.proxy.origin ?? "") ||
            trustedProxies
              .split(WHITESPACE)
              .map((value) => value.trim())
              .filter(Boolean)
              .join() !== active.proxy.trustedProxies.join())))) ||
    (exposure === "lan" && lanPortField.input !== String(active.lan.port));

  const readCertificate = useMountedLoad<HTMLElement>([owner], async (signal) => {
    if (!owner) {
      return;
    }
    try {
      const { data, error: failure } = await api.connections.certificate.get();
      if (signal.aborted) {
        return;
      }
      if (failure) {
        setError(errorMessage(failure, "Unable to read the certificate"));
        return;
      }
      setCertificate(data);
    } catch (cause) {
      if (!signal.aborted) {
        setError(errorMessage(cause, "Unable to read the certificate"));
      }
    }
  });

  const finishTailscale = useCallback(
    (node: HTMLElement | null) => {
      if (node === null || !connecting) {
        return;
      }
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = Date.now() + 10 * 60_000;
      const poll = async () => {
        try {
          const { data, error: failure } = await api.connections.tailscale.embedded.get();
          if (stopped) {
            return;
          }
          if (failure) {
            setError(errorMessage(failure, "Unable to check Tailscale"));
            setConnecting(false);
            return;
          }
          setEmbedded((previous) => ({ ...data, approvalUrl: previous?.approvalUrl }));
          if (data.state === "Running" && !data.httpsEnabled && !requestedApproval.current) {
            requestedApproval.current = true;
            const approval = await api.connections.tailscale.https.post();
            if (stopped) {
              return;
            }
            if (approval.error) {
              setError(errorMessage(approval.error, "Unable to request HTTPS authorization"));
              setConnecting(false);
              return;
            }
            setEmbedded(approval.data);
          }
          if (data.httpsEnabled && (data.state === "Running" || data.state === "ready")) {
            setBusy(true);
            try {
              const activated = await api.connections.put({
                enabled: true,
                tailscaleMode: "embedded",
                transport: "tailscale",
              });
              if (stopped) {
                return;
              }
              if (activated.error) {
                setError(errorMessage(activated.error, "Unable to enable private HTTPS"));
              } else {
                setNotice("Private HTTPS is ready. Pair a device to connect to Tofu.");
                setEmbedded({ ...data, state: "ready" });
                setEnabled(true);
                await onChanged();
              }
            } finally {
              setBusy(false);
              setConnecting(false);
            }
            return;
          }
          if (Date.now() >= deadline) {
            setError("Tailscale setup timed out. Click Connect to continue when you are ready.");
            setConnecting(false);
            return;
          }
          timer = setTimeout(poll, 1500);
        } catch (cause) {
          if (!stopped) {
            setError(errorMessage(cause, "Unable to finish Tailscale setup"));
            setConnecting(false);
          }
        }
      };
      void poll();
      return () => {
        stopped = true;
        clearTimeout(timer);
      };
    },
    [connecting, onChanged, setEnabled],
  );

  const check = async () => {
    setChecking(true);
    setError(null);
    try {
      const { data, error: failure } = await api.connections.tailscale.check.post();
      if (failure) {
        setError(errorMessage(failure, "Unable to check Tailscale"));
        return;
      }
      setTailscale(data);
    } finally {
      setChecking(false);
    }
  };

  const apply = handleSubmit(form, async (input) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const { data, error: failure } = await api.connections.put(input);
      if (failure) {
        setError(errorMessage(failure, `Unable to change ${label.toLowerCase()} sharing`));
        return;
      }
      const shared =
        data.config.lan.enabled || data.config.proxy.enabled || data.config.tailscale.enabled;
      setNotice(
        enabled
          ? `${label} sharing is on. Other connections are unchanged.`
          : shared
            ? `${label} sharing is off. Other connections are unchanged.`
            : "Remote access is off. Only this computer can connect.",
      );
      await onChanged();
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  });

  const connectTailscale = async () => {
    setError(null);
    try {
      const { data, error: failure } = await api.connections.tailscale.enroll.post();
      if (failure) {
        setError(errorMessage(failure, "Unable to start Tailscale"));
        return;
      }
      setEmbedded(data);
      requestedApproval.current = false;
      setNotice(null);
      setConnecting(true);
    } finally {
      setChecking(false);
    }
  };

  const certificateTask = async (
    action: "create" | "download" | "show",
    fallback: string,
    task: () => Promise<string | undefined>,
  ) => {
    setCertificateAction(action);
    setError(null);
    if (action !== "show") {
      setNotice(null);
    }
    try {
      const failure = await task();
      if (failure) {
        setError(failure);
      }
    } catch (cause) {
      setError(errorMessage(cause, fallback));
    } finally {
      setCertificateAction(null);
    }
  };
  const createCertificate = () =>
    certificateTask("create", "Unable to create the certificate", async () => {
      const { data, error: failure } = await api.connections.certificate.post();
      if (failure) {
        return errorMessage(failure, "Unable to create the certificate");
      }
      setCertificate({ certificate: data });
      setNotice(
        "Local certificate created. Download the installation CA to trust it on your other devices.",
      );
      setShowingCertificate(true);
    });
  const downloadCertificate = () =>
    certificateTask("download", "Unable to download the installation CA", async () => {
      if (session.capabilities.hostNative) {
        const { data, error: failure } = await api.connections.certificate.download.post();
        if (failure) {
          return errorMessage(failure, "Unable to save the installation CA");
        }
        if (data.path) {
          setNotice(`Installation CA saved to ${data.path}`);
        }
        return;
      }
      const { data, error: failure } = await api.connections.certificate.download.get();
      if (failure) {
        return errorMessage(failure, "Unable to download the installation CA");
      }
      const url = URL.createObjectURL(new Blob([data], { type: "application/x-pem-file" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "Tofu-CA.pem";
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice("Installation CA download started.");
    });
  const showCertificate = () =>
    certificateTask("show", "Unable to read the certificate", async () => {
      const { data, error: failure } = await api.connections.certificate.get();
      if (failure) {
        return errorMessage(failure, "Unable to read the certificate");
      }
      setCertificate(data);
      setShowingCertificate(true);
    });

  return (
    <section
      aria-labelledby="network-access-title"
      className="flex flex-col gap-2.5"
      ref={finishTailscale}
    >
      <div className={header} ref={readCertificate}>
        <h3 id="network-access-title">Network access</h3>
        <Badge variant={state.enabled ? "secondary" : "outline"}>
          {state.enabled ? "Enabled" : "Off"}
        </Badge>
      </div>
      <p className="text-muted-foreground text-[12px] leading-[1.7]">
        Turn on each connection separately; they can be used at the same time. Each address pairs
        devices separately, and every device needs its own invitation.
      </p>
      <ToggleGroup
        aria-label="Connection"
        className="grid w-full grid-cols-3 *:min-w-0 *:whitespace-normal max-[620px]:grid-cols-[1fr] max-[620px]:*:min-h-11"
        disabled={busy || connecting || checking}
        onValueChange={([value]) => {
          if (value === "lan" || value === "tailscale" || value === "proxy") {
            setExposure(value);
            setEnabled(active[value].enabled);
            setError(null);
            setNotice(null);
          }
        }}
        value={[exposure]}
        variant="outline"
      >
        {exposures.map((key) => (
          <ToggleGroupItem key={key} value={key}>
            {exposureLabels[key]} · {stateLabels[state.exposures[key].state]}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <Form of={form} onSubmit={() => setConfirming(true)}>
        <FieldGroup className={list}>
          <Field
            className="border-border items-center gap-6 px-5 py-[22px] not-first:border-t has-[>[data-slot=field-content]]:items-center max-[760px]:flex-wrap max-[760px]:gap-4 max-[760px]:px-4 max-[760px]:py-[18px] [&_[data-slot=field-content]]:min-w-0 [&_[data-slot=field-content]]:gap-2 max-[760px]:[&_[data-slot=field-content]]:basis-full [&>input]:w-[150px] [&>input]:shrink-0"
            orientation="horizontal"
          >
            <FieldContent>
              <FieldLabel htmlFor="exposure-enabled">Share over {label.toLowerCase()}</FieldLabel>
              <FieldDescription id="exposure-enabled-description">
                {status.state === "failed"
                  ? status.detail
                  : status.state === "starting"
                    ? "Starting…"
                    : active[exposure].enabled
                      ? "Authorized devices can connect through this connection."
                      : "Off. Other connections are not affected."}
              </FieldDescription>
            </FieldContent>
            <Switch
              aria-describedby="exposure-enabled-description"
              checked={enabled}
              disabled={busy || connecting || checking}
              id="exposure-enabled"
              onCheckedChange={setEnabled}
            />
          </Field>
          <div className="border-border flex flex-col gap-5 border-t p-5 max-[620px]:px-3.5 max-[620px]:py-4">
            {exposure === "tailscale" ? (
              <div className="flex flex-col gap-[18px]">
                <ToggleGroup
                  aria-label="Tailscale installation"
                  className="max-w-full flex-wrap max-[620px]:*:min-h-11"
                  disabled={busy || connecting || checking}
                  onValueChange={(values) => {
                    if (values[0] === "embedded" || values[0] === "system") {
                      setTailscaleMode(values[0]);
                    }
                  }}
                  value={[tailscaleMode]}
                >
                  <ToggleGroupItem value="embedded">Built into Tofu</ToggleGroupItem>
                  <ToggleGroupItem value="system">Existing installation</ToggleGroupItem>
                </ToggleGroup>
                {tailscaleMode === "embedded" ? (
                  <div className="flex min-w-0 flex-col gap-3.5">
                    <p className="text-muted-foreground text-[12px] leading-[1.7]">
                      Connect Tofu itself to your private network. No separate Tailscale app is
                      needed on this server. Other devices still need a route into your tailnet and
                      a Tofu invitation. Connect starts sign-in and HTTPS authorization, then turns
                      on private remote access automatically.
                    </p>
                    <div className={actions}>
                      <Badge variant="outline">
                        {embedded?.state === "Running"
                          ? embedded.httpsEnabled
                            ? "Connected · HTTPS available"
                            : "Connected · HTTPS not enabled"
                          : embedded?.state === "ready"
                            ? "Private HTTPS is ready"
                            : (embedded?.state ?? "Not checked")}
                      </Badge>
                      <Button
                        disabled={busy || checking || connecting || !owner}
                        onClick={() => void connectTailscale()}
                        variant="outline"
                      >
                        {connecting ? "Connecting…" : "Connect Tofu to Tailscale"}
                      </Button>
                      {connecting ? (
                        <Button
                          disabled={busy}
                          onClick={() => {
                            setConnecting(false);
                            setNotice("Setup paused. Click Connect to resume.");
                          }}
                          variant="ghost"
                        >
                          Cancel setup
                        </Button>
                      ) : null}
                    </div>
                    {connecting ? (
                      <p className={muted} role="status">
                        {busy
                          ? "Enabling private HTTPS…"
                          : embedded?.authUrl
                            ? "Finish signing in to Tailscale. Tofu will continue automatically."
                            : embedded?.httpsEnabled === false && embedded.state === "Running"
                              ? "Authorize HTTPS below. Tofu will continue automatically."
                              : "Waiting for Tailscale…"}
                      </p>
                    ) : null}
                    {embedded?.authUrl &&
                    URL.parse(embedded.authUrl)?.origin === "https://login.tailscale.com" ? (
                      <a href={embedded.authUrl} rel="noopener noreferrer" target="_blank">
                        Sign in to Tailscale
                      </a>
                    ) : null}
                    {embedded?.origin ? (
                      <code className={originCode}>{embedded.origin}</code>
                    ) : null}
                    {embedded?.state === "https-disabled" ||
                    (embedded?.state === "Running" && embedded.httpsEnabled === false) ? (
                      <Alert>
                        <TriangleAlertIcon />
                        <AlertTitle>Enable HTTPS certificates in Tailscale</AlertTitle>
                        <AlertDescription>
                          {connecting
                            ? "Approve HTTPS in Tailscale. Tofu checks automatically and enables private access after you approve."
                            : "Click Connect to resume setup and activate private access after authorization."}{" "}
                          If Tailscale shows DNS settings, enable MagicDNS and HTTPS Certificates
                          there.
                          <a
                            href={
                              embedded.approvalUrl &&
                              [
                                "https://login.tailscale.com",
                                "https://console.tailscale.com",
                              ].includes(URL.parse(embedded.approvalUrl)?.origin ?? "")
                                ? embedded.approvalUrl
                                : "https://console.tailscale.com/admin/dns"
                            }
                            rel="noopener noreferrer"
                            target="_blank"
                          >
                            Authorize HTTPS in Tailscale
                          </a>
                        </AlertDescription>
                      </Alert>
                    ) : null}
                    {owner ? null : (
                      <p>Connect the Tailscale account on {session.server.name} itself.</p>
                    )}
                    <p className={muted}>
                      Tailnet access and Tofu access are separate. Sharing with someone on another
                      tailnet requires authorized node sharing or an access rule in Tailscale.
                    </p>
                  </div>
                ) : (
                  <>
                    {tailscale === null && active.tailscale.enabled ? (
                      <Alert>
                        <ShieldCheckIcon />
                        <AlertTitle>Private HTTPS through Tailscale</AlertTitle>
                        <AlertDescription>
                          {active.tailscale.origin
                            ? `Tofu serves ${active.tailscale.origin} on your tailnet.`
                            : "Check Tailscale to confirm its address."}
                        </AlertDescription>
                      </Alert>
                    ) : tailscale === null ? (
                      <p className={muted}>
                        Recommended. Not checked yet: Tofu has not looked at Tailscale on this
                        computer.
                      </p>
                    ) : (
                      <Alert variant={tailscale.state === "conflict" ? "destructive" : "default"}>
                        {tailscale.state === "ready" ? <ShieldCheckIcon /> : <TriangleAlertIcon />}
                        <AlertTitle>{tailscaleTitles[tailscale.state]}</AlertTitle>
                        <AlertDescription>
                          {"detail" in tailscale ? `${tailscale.detail}. ` : ""}
                          {tailscaleGuidance[tailscale.state]}
                          {"origin" in tailscale ? (
                            <code className={originCode}>{tailscale.origin}</code>
                          ) : null}
                        </AlertDescription>
                      </Alert>
                    )}
                    <div className={actions}>
                      <Button
                        disabled={checking || busy}
                        onClick={() => void check()}
                        size="sm"
                        variant="outline"
                      >
                        {checking ? "Checking…" : "Check Tailscale"}
                      </Button>
                      <span className={muted}>
                        Tailscale is a private network, not a sign-in: every device still needs an
                        invitation. Tofu never turns on Funnel.
                      </span>
                    </div>
                  </>
                )}
              </div>
            ) : exposure === "proxy" ? (
              <div className="flex flex-col gap-[18px]">
                <TextField
                  description="Your reverse proxy terminates HTTPS and forwards to this server on this computer. It must pass cookies and Range requests and stream responses without buffering."
                  disabled={busy}
                  field={{ ...proxyOriginField }}
                  id="proxy-origin"
                  inputMode="url"
                  label="HTTPS address"
                  placeholder="https://tofu.example.com"
                />
                <Field data-invalid={Boolean(trustedProxiesField.errors)}>
                  <FieldLabel htmlFor="trusted-proxies">Trusted proxy addresses</FieldLabel>
                  <Textarea
                    {...trustedProxiesField.props}
                    aria-invalid={Boolean(trustedProxiesField.errors)}
                    disabled={busy || !owner}
                    id="trusted-proxies"
                    onChange={(event) => trustedProxiesField.onChange(event.target.value)}
                    placeholder="192.168.1.2"
                    readOnly={!owner}
                    value={trustedProxies}
                  />
                  <FieldDescription>
                    {owner
                      ? "Forwarded client addresses are honored only from these proxies. A proxy on this computer is always trusted."
                      : `Change this on ${session.server.name} itself.`}
                  </FieldDescription>
                </Field>
              </div>
            ) : (
              <div className="flex flex-col gap-[18px]">
                <Alert>
                  <ShieldCheckIcon />
                  <AlertTitle>HTTPS on your local network, without Tailscale</AlertTitle>
                  <AlertDescription>
                    Browsers on the same network open Tofu at a local HTTPS address. Tofu creates a
                    private certificate authority (CA) for this server, and each device must trust
                    it before its browser connects: browsers cannot trust a private certificate
                    automatically. Installing a CA is a deliberate step on each device, and the
                    steps differ by browser and system.
                  </AlertDescription>
                </Alert>
                <ol className="text-muted-foreground list-decimal pl-5 text-[12px] leading-[1.7]">
                  <li>Create the local certificate on {session.server.name}.</li>
                  <li>
                    Download the installation CA, install it as trusted on each device that will
                    connect, and compare its SHA-256 fingerprint with the one shown here.
                  </li>
                  <li>Turn on local network sharing, then pair each browser with an invitation.</li>
                </ol>
                <TextField
                  description={`Other devices use this HTTPS port. Tofu itself listens only on this computer, at port ${state.listening.port}.`}
                  disabled={busy}
                  field={{ ...lanPortField }}
                  id="lan-port"
                  inputMode="numeric"
                  label="Local network port"
                  max={65_535}
                  min={1}
                  type="number"
                />
                {owner ? (
                  <div className={actions}>
                    <Button
                      disabled={busy || certificateAction !== null || active.lan.enabled}
                      onClick={() => void createCertificate()}
                      variant="outline"
                    >
                      {certificateAction === "create"
                        ? "Creating…"
                        : certificate?.certificate
                          ? "Renew local certificate"
                          : "Create local certificate"}
                    </Button>
                    <Button
                      disabled={busy || certificateAction !== null || !certificate?.certificate}
                      onClick={() => void downloadCertificate()}
                      variant="outline"
                    >
                      {certificateAction === "download" ? "Saving…" : "Download installation CA"}
                    </Button>
                    <Button
                      disabled={busy || certificateAction !== null}
                      onClick={() => void showCertificate()}
                      variant="outline"
                    >
                      {certificateAction === "show" ? "Loading…" : "Show certificate"}
                    </Button>
                  </div>
                ) : (
                  <p>Prepare certificates on {session.server.name} itself.</p>
                )}
                {owner && active.lan.enabled ? (
                  <p className={muted}>
                    Turn off local network sharing before renewing the certificate.
                  </p>
                ) : null}
                {certificate ? (
                  <p className={muted}>
                    {certificate.certificate ? (
                      <>
                        CA SHA-256: <code>{certificate.certificate.fingerprint}</code>
                        <br />
                        Covers {certificate.certificate.names}. Expires{" "}
                        {new Date(certificate.certificate.expiresAt).toLocaleDateString()}.
                      </>
                    ) : (
                      "No local certificate yet."
                    )}
                  </p>
                ) : null}
                <p className={muted}>
                  Devices on guest or isolated Wi-Fi may not reach this computer. Only addresses the
                  certificate covers are offered; renew it after this computer's address or name
                  changes.
                </p>
              </div>
            )}
          </div>
        </FieldGroup>
        {dirty &&
        !(owner && enabled && exposure === "tailscale" && tailscaleMode === "embedded") ? (
          <div className={actions}>
            <Button disabled={busy} type="submit">
              Apply
            </Button>
            <span className={muted}>Unsaved {label.toLowerCase()} settings</span>
          </div>
        ) : null}
      </Form>
      <ErrorAlert message={error ?? getDeepError(form)} />
      {notice ? (
        <p className={statusLine} role="status">
          <CheckIcon aria-hidden="true" />
          {notice}
        </p>
      ) : null}
      <Dialog onOpenChange={setShowingCertificate} open={showingCertificate}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Local network certificate</DialogTitle>
            <DialogDescription>
              Compare this CA fingerprint with the certificate you install on each device.
            </DialogDescription>
          </DialogHeader>
          {certificate?.certificate ? (
            <dl className="flex flex-col gap-3 wrap-anywhere">
              <div>
                <dt>CA SHA-256</dt>
                <dd>
                  <code>{certificate.certificate.fingerprint}</code>
                </dd>
              </div>
              <div>
                <dt>Server certificate expires</dt>
                <dd>{new Date(certificate.certificate.expiresAt).toLocaleString()}</dd>
              </div>
              <div>
                <dt>Covered names and addresses</dt>
                <dd>{certificate.certificate.names}</dd>
              </div>
            </dl>
          ) : (
            <p>No local certificate yet. Create one on this server first.</p>
          )}
          <DialogFooter showCloseButton />
        </DialogContent>
      </Dialog>
      <AlertDialog onOpenChange={setConfirming} open={confirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {enabled
                ? `Change ${label.toLowerCase()} sharing?`
                : `Turn off ${label.toLowerCase()} sharing?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {enabled
                ? "Authorized devices connect through this address. Other connections and downloads keep running."
                : "Devices using this address disconnect. Other connections, downloads, files and saved devices are kept."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={() => void apply()}>
              {busy ? "Applying…" : "Apply"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
