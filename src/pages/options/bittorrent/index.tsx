import { Form, getDeepError, useField, useForm } from "@formisch/react";
import { defineRoute } from "@teyik0/furin";
import { useQuery } from "@teyik0/furin/client";
import { useAtomValue } from "jotai";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";
import * as v from "valibot";

import {
  defaultTorrentNetwork,
  torrentNetworkSchema,
} from "../../../api/modules/torrents/network-model";
import type { Settings } from "../../../api/modules/torrents/settings-model";
import type { SessionStats } from "../../../api/modules/torrents/types";
import { AccessRequired, SettingsSkeleton } from "../../../components/access-required";
import { OptionSelect } from "../../../components/option-select";
import { Alert, AlertDescription } from "../../../components/ui/alert";
import { Button } from "../../../components/ui/button";
import { Checkbox } from "../../../components/ui/checkbox";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "../../../components/ui/field";
import { Input } from "../../../components/ui/input";
import { Switch } from "../../../components/ui/switch";
import { Textarea } from "../../../components/ui/textarea";
import { useAsyncAction } from "../../../hooks/use-async-action";
import { useSettingsAction } from "../../../hooks/use-settings-action";
import { api } from "../../../lib/client";
import { dashboardAtom, sessionAtom } from "../../../state/workspace";

export const route = defineRoute("/options/bittorrent/")
  .config({ mode: "ssr" })
  .head(() => ({ meta: [{ title: "BitTorrent settings — Tofu" }] }))
  .page(() => {
    const session = useAtomValue(sessionAtom);
    const live = useAtomValue(dashboardAtom);
    if (session && !session.capabilities.owner) {
      return (
        <AccessRequired
          description="BitTorrent network routing is configured by the owner of this server."
          title="Owner access required"
        />
      );
    }
    if (!(session && live?.host)) {
      return <SettingsSkeleton label="Loading BitTorrent settings" />;
    }
    return <NetworkSettings session={live.host.session} settings={live.host.settings} />;
  });

const sectionClass =
  "border-border bg-card [&_h3]:text-foreground [&_legend[data-slot=field-legend]]:text-foreground [&_summary:focus-visible]:outline-ring [&_summary>svg]:text-muted-foreground [&_summary_small]:text-muted-foreground min-w-0 rounded-[14px] border p-5 max-[760px]:p-4 [&_[data-slot=field-description]]:text-[12px] [&_details[open]>summary>svg]:[transform:rotate(180deg)] [&_h3]:flex [&_h3]:items-center [&_h3]:gap-3 [&_h3]:p-0 [&_h3]:text-[14px] [&_h3]:font-semibold [&_legend[data-slot=field-legend]]:mx-0 [&_legend[data-slot=field-legend]]:mt-0 [&_legend[data-slot=field-legend]]:mb-4 [&_legend[data-slot=field-legend]]:flex [&_legend[data-slot=field-legend]]:items-center [&_legend[data-slot=field-legend]]:gap-3 [&_legend[data-slot=field-legend]]:p-0 [&_legend[data-slot=field-legend]]:text-[14px] [&_legend[data-slot=field-legend]]:font-semibold [&_summary]:flex [&_summary]:cursor-pointer [&_summary]:list-none [&_summary]:items-center [&_summary]:gap-3 [&_summary_small]:ml-auto [&_summary_small]:text-right [&_summary_small]:text-[12px] max-[760px]:[&_summary_small]:max-w-[130px] [&_summary::-webkit-details-marker]:hidden [&_summary:focus-visible]:rounded-[4px] [&_summary:focus-visible]:outline-2 [&_summary:focus-visible]:outline-offset-[6px] [&_summary>svg]:size-3.5 [&_summary>svg]:shrink-0";
const chipClass =
  "border-border w-auto flex-[0_0_auto] gap-2 rounded-[8px] border px-3 py-2.5 [&_[data-slot=field-label]]:cursor-pointer [&_[data-slot=field-label]]:text-[13px]";
const gridClass = "grid grid-cols-2 gap-5 max-[760px]:grid-cols-[minmax(0,1fr)]";
const numberClass = "text-muted-foreground font-mono text-[11px] font-normal";
type Network = NonNullable<Settings["network"]>;

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Network, proxy and blocklist settings share one draft form.
function NetworkSettings({ settings, session }: { settings: Settings; session: SessionStats }) {
  const form = useForm({
    initialInput: {
      clearPassword: false,
      draft: structuredClone(settings.network ?? defaultTorrentNetwork),
    },
    schema: v.pipe(
      v.object({ clearPassword: v.boolean(), draft: torrentNetworkSchema }),
      v.check(
        (input) => input.draft.proxy.type === "none" || Boolean(input.draft.proxy.host.trim()),
        "Enter a proxy host",
      ),
      v.check(
        (input) => input.draft.proxy.type === "none" || input.draft.proxy.port >= 1,
        "Enter a proxy port from 1 to 65535",
      ),
    ),
  });
  const draftField = useField(form, { path: ["draft"] });
  const draft = draftField.input as Network;
  const setDraft = draftField.onChange;
  const { input: clearPassword = false, onChange: setClearPassword } = useField(form, {
    path: ["clearPassword"],
  });
  const [saved, setSaved] = useState(false);
  const { data: interfaces } = useQuery(api["torrent-network"].interfaces.get.live());
  const { saveSettings } = useSettingsAction();
  const { busy, error: serverError, action } = useAsyncAction("Unable to apply network settings");
  const restricted = draft.proxy.type !== "none";
  const bound = Boolean(draft.bindAddress || draft.bindInterface);
  const hasSavedPassword = Boolean(settings.networkHasProxyPassword);
  const error = serverError ?? getDeepError(form);
  const toggles = (items: readonly (readonly [keyof Network & string, string, boolean])[]) =>
    items.map(([key, label, disabled]) => (
      <Field className={chipClass} key={key} orientation="horizontal">
        <Checkbox
          checked={draft[key] as boolean}
          disabled={busy || disabled}
          id={`torrent-${key}`}
          onCheckedChange={(checked) => setDraft({ ...draft, [key]: checked })}
        />
        <FieldLabel htmlFor={`torrent-${key}`}>{label}</FieldLabel>
      </Field>
    ));
  return (
    <Form
      aria-busy={busy}
      className="flex flex-col gap-3"
      of={form}
      onSubmit={(input) => {
        setSaved(false);
        action(async () => {
          const updated = await saveSettings({
            clearProxyPassword: input.clearPassword,
            network: input.draft,
          });
          setDraft(structuredClone(updated.network ?? defaultTorrentNetwork));
          setClearPassword(false);
          setSaved(true);
        });
      }}
    >
      {session.networkError ? (
        <Alert className="mb-4" variant="destructive">
          <AlertDescription>
            Transfers are stopped: {session.networkError} Reconnect the selected interface or save
            another network configuration.
          </AlertDescription>
        </Alert>
      ) : null}
      <header className="[&>div>p]:text-muted-foreground mb-2 flex items-center justify-between gap-5 [&_h2]:mb-1.5 [&_h2]:text-[24px] [&_h2]:font-semibold [&_h2]:tracking-[-0.6px] [&>div>p]:text-[13px] [&>div>p]:leading-normal">
        <div>
          <h2>BitTorrent</h2>
          <p>Choose how Tofu connects to peers.</p>
        </div>
        <p className="text-muted-foreground max-w-[40%] text-right text-[12px] leading-normal wrap-anywhere max-[760px]:hidden">
          {settings.network?.proxy.type !== "none" && settings.network?.proxy.type
            ? "Proxy routing"
            : settings.network?.bindInterface || "System routing"}
        </p>
      </header>
      <section className={sectionClass}>
        <FieldSet disabled={busy}>
          <FieldLegend>
            <span aria-hidden="true" className={numberClass}>
              01
            </span>
            Connection
          </FieldLegend>
          <FieldGroup className={gridClass}>
            <Field>
              <FieldLabel htmlFor="torrent-interface">Network interface</FieldLabel>
              <OptionSelect
                ariaDescribedBy="torrent-interface-description"
                disabled={busy}
                id="torrent-interface"
                onValueChange={(value) => setDraft({ ...draft, bindInterface: value })}
                options={[
                  { label: "Automatic · system routing", value: "" },
                  ...[
                    ...new Set([
                      ...(interfaces?.map(({ name }) => name) ?? []),
                      draft.bindInterface,
                    ]),
                  ]
                    .filter(Boolean)
                    .map((name) => ({ label: name, value: name })),
                ]}
                value={draft.bindInterface}
              />
              <FieldDescription id="torrent-interface-description">
                Choose a VPN to keep transfers on that interface.
              </FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="torrent-encryption">Peer encryption</FieldLabel>
              <OptionSelect
                ariaDescribedBy="torrent-encryption-description"
                disabled={busy}
                id="torrent-encryption"
                onValueChange={(value) => setDraft({ ...draft, encryption: value })}
                options={[
                  { label: "Prefer encrypted", value: "preferred" },
                  { label: "Require encrypted", value: "required" },
                  { label: "Disabled", value: "disabled" },
                ]}
                value={draft.encryption}
              />
              <FieldDescription id="torrent-encryption-description">
                Use encrypted connections when available.
              </FieldDescription>
            </Field>
          </FieldGroup>
          <details
            className="border-border mt-1 border-t pt-4 text-[13px]"
            onInvalidCapture={(event) => {
              event.currentTarget.open = true;
            }}
          >
            <summary>
              <span>Advanced connection settings</span>
              <small>Ports, addresses &amp; limits</small>
              <ChevronDownIcon aria-hidden="true" />
            </summary>
            <FieldGroup className={`mt-5 ${gridClass}`}>
              <Field>
                <FieldLabel htmlFor="torrent-bind-address">Local address</FieldLabel>
                <Input
                  id="torrent-bind-address"
                  list="torrent-addresses"
                  maxLength={128}
                  onChange={(event) => setDraft({ ...draft, bindAddress: event.target.value })}
                  placeholder="Automatic"
                  value={draft.bindAddress}
                />
                <datalist id="torrent-addresses">
                  {interfaces
                    ?.filter(({ name }) => !draft.bindInterface || draft.bindInterface === name)
                    .map(({ name, address }) => (
                      <option key={`${name}-${address}`} label={name} value={address} />
                    ))}
                </datalist>
                <FieldDescription>
                  Transfers never fall back to another local address.
                </FieldDescription>
              </Field>
              {(
                [
                  ["listenPort", "Incoming port", 0, 65_535],
                  ["dhtPort", "DHT port", 0, 65_535],
                  ["maxConnections", "Total peer connections", 1, 10_000],
                  ["maxConnectionsPerTorrent", "Connections per torrent", 1, 1000],
                ] as const
              ).map(([key, label, min, max]) => (
                <Field key={key}>
                  <FieldLabel htmlFor={`torrent-${key}`}>{label}</FieldLabel>
                  <Input
                    id={`torrent-${key}`}
                    max={max}
                    min={min}
                    onChange={(event) => setDraft({ ...draft, [key]: Number(event.target.value) })}
                    required
                    type="number"
                    value={draft[key]}
                  />
                  {min === 0 ? (
                    <FieldDescription>0 selects an available port automatically.</FieldDescription>
                  ) : null}
                </Field>
              ))}
            </FieldGroup>
          </details>
        </FieldSet>
      </section>
      <section className={sectionClass}>
        <FieldSet disabled={busy}>
          <FieldLegend>
            <span aria-hidden="true" className={numberClass}>
              02
            </span>
            Discovery &amp; transport
          </FieldLegend>
          <FieldGroup className="flex-row flex-wrap gap-2">
            {toggles([
              ["dht", "DHT", draft.proxy.type === "http"],
              ["pex", "Peer exchange", false],
              ["lsd", "Local discovery", restricted || bound],
              ["utp", "µTP", draft.proxy.type === "http"],
            ])}
          </FieldGroup>
          <details className="border-border mt-1 border-t pt-4 text-[13px]">
            <summary>
              <span>Automatic port mapping</span>
              <small>UPnP &amp; NAT-PMP</small>
              <ChevronDownIcon aria-hidden="true" />
            </summary>
            <FieldGroup className="mt-5 flex-row flex-wrap gap-2">
              {toggles([
                ["natUpnp", "UPnP", restricted || bound],
                ["natPmp", "NAT-PMP", restricted || bound],
              ])}
            </FieldGroup>
          </details>
          {bound && !restricted ? (
            <Alert>
              <AlertDescription>
                Address binding disables UDP trackers, local discovery and automatic port mapping.
                DHT and µTP use the selected local address.
              </AlertDescription>
            </Alert>
          ) : null}
          {session.networkEffective ? (
            <FieldDescription>
              {[
                ["Incoming connections", session.networkEffective.incoming],
                ["DHT", session.networkEffective.dht],
                ["µTP", session.networkEffective.utp],
              ]
                .map(([label, enabled]) => `${label}: ${enabled ? "enabled" : "disabled"}`)
                .join(" · ")}
            </FieldDescription>
          ) : null}
        </FieldSet>
      </section>
      <section className={sectionClass}>
        <details
          onInvalidCapture={(event) => {
            event.currentTarget.open = true;
          }}
        >
          <summary>
            <h3>
              <span aria-hidden="true" className={numberClass}>
                03
              </span>
              Proxy
            </h3>
            <small>
              {draft.proxy.type === "none" ? "Direct connection" : draft.proxy.type.toUpperCase()}
            </small>
            <ChevronDownIcon aria-hidden="true" />
          </summary>
          <FieldSet className="mt-5" disabled={busy}>
            <FieldDescription>
              Routes torrent peers, trackers, torrent URL downloads and web seeds through the
              selected proxy. Source searches, feed requests and AniList use the normal application
              connection.
            </FieldDescription>
            <FieldGroup className={gridClass}>
              <Field>
                <FieldLabel htmlFor="torrent-proxy-type">Proxy type</FieldLabel>
                <OptionSelect
                  disabled={busy}
                  id="torrent-proxy-type"
                  onValueChange={(type) => setDraft({ ...draft, proxy: { ...draft.proxy, type } })}
                  options={[
                    { label: "None", value: "none" },
                    { label: "HTTP CONNECT", value: "http" },
                    { label: "SOCKS5", value: "socks5" },
                  ]}
                  value={draft.proxy.type}
                />
              </Field>
              {restricted ? (
                <>
                  {(
                    [
                      [
                        "host",
                        "Proxy host",
                        { autoComplete: "off", maxLength: 253, required: true },
                      ],
                      [
                        "port",
                        "Proxy port",
                        { max: 65_535, min: 1, required: true, type: "number" },
                      ],
                      ["username", "Username", { autoComplete: "off", maxLength: 255 }],
                      [
                        "password",
                        "Password",
                        {
                          autoComplete: "new-password",
                          maxLength: 1024,
                          placeholder: hasSavedPassword ? "Saved password" : "Optional",
                          type: "password",
                        },
                        "Leave empty to keep the saved password.",
                      ],
                      [
                        "dnsResolver",
                        "DNS resolver through proxy",
                        { maxLength: 2048, type: "url" },
                        "DHT bootstrap hostnames use this JSON DNS endpoint through the proxy. The proxy server's own hostname still uses system DNS.",
                        "dns",
                      ],
                    ] as const
                  ).map(([key, label, props, description, id = key]) => (
                    <Field key={key}>
                      <FieldLabel htmlFor={`torrent-proxy-${id}`}>{label}</FieldLabel>
                      <Input
                        {...props}
                        id={`torrent-proxy-${id}`}
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            proxy: {
                              ...draft.proxy,
                              [key]:
                                key === "port" ? Number(event.target.value) : event.target.value,
                            },
                          })
                        }
                        value={
                          key === "dnsResolver"
                            ? (draft.proxy.dnsResolver ?? "https://cloudflare-dns.com/dns-query")
                            : draft.proxy[key]
                        }
                      />
                      {/* biome-ignore lint/suspicious/noUnnecessaryConditions: Only some proxy fields have a description. */}
                      {description ? <FieldDescription>{description}</FieldDescription> : null}
                    </Field>
                  ))}
                  {hasSavedPassword ? (
                    <Field orientation="horizontal">
                      <FieldLabel htmlFor="torrent-clear-password">
                        Remove saved password
                      </FieldLabel>
                      <Switch
                        checked={clearPassword}
                        disabled={busy}
                        id="torrent-clear-password"
                        onCheckedChange={setClearPassword}
                      />
                    </Field>
                  ) : null}
                </>
              ) : null}
            </FieldGroup>
            {restricted ? (
              <Alert>
                <AlertDescription>
                  SOCKS5 supports UDP trackers, DHT lookups and µTP when the proxy provides UDP
                  ASSOCIATE. HTTP CONNECT disables these UDP protocols. Local discovery, port
                  mapping and incoming TCP connections remain disabled. Proxy failures never switch
                  traffic to a direct route.
                </AlertDescription>
              </Alert>
            ) : null}
          </FieldSet>
        </details>
      </section>
      <section className={sectionClass}>
        <details>
          <summary>
            <h3>
              <span aria-hidden="true" className={numberClass}>
                04
              </span>
              IP filtering
            </h3>
            <small>
              {draft.blocklist.trim() ? "Filtering configured" : "No blocked addresses"}
            </small>
            <ChevronDownIcon aria-hidden="true" />
          </summary>
          <FieldSet className="mt-5" disabled={busy}>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="torrent-blocklist">Blocked addresses and ranges</FieldLabel>
                <Textarea
                  aria-describedby="torrent-blocklist-description"
                  id="torrent-blocklist"
                  maxLength={2_000_000}
                  onChange={(event) => setDraft({ ...draft, blocklist: event.target.value })}
                  rows={7}
                  value={draft.blocklist}
                />
                <FieldDescription id="torrent-blocklist-description">
                  One IP address, CIDR subnet, IP range, eMule or PeerGuardian entry per line. IPv4
                  and IPv6 are supported.
                </FieldDescription>
              </Field>
            </FieldGroup>
          </FieldSet>
        </details>
      </section>
      <footer className="[&_p]:text-muted-foreground flex items-center justify-between gap-5 pt-2 max-[760px]:flex-col max-[760px]:items-stretch [&_button]:shrink-0 [&_p]:max-w-[340px] [&_p]:text-[12px] [&_p]:leading-normal">
        <p>Saving reconnects transfers. Queued and paused torrents keep their state.</p>
        <Button disabled={busy} type="submit">
          {busy ? "Reconnecting transfers…" : "Save network settings"}
        </Button>
      </footer>
      {saved ? (
        <p className="mt-3 text-sm" role="status">
          Network settings applied.
        </p>
      ) : null}
      {error ? (
        <Alert className="mt-4" variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
    </Form>
  );
}
