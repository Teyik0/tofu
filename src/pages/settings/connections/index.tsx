import { defineRoute } from "@teyik0/furin";
import { useAtomValue } from "jotai";
import { useCallback, useRef, useState } from "react";

import { SettingsSkeleton } from "../../../components/access-required";
import { Alert, AlertDescription } from "../../../components/ui/alert";
import { useMountedLoad } from "../../../hooks/use-mounted-load";
import { api } from "../../../lib/client";
import { errorMessage } from "../../../lib/errors";
import { sessionAtom } from "../../../state/workspace";
import { AuthorizedDevices } from "./-authorized-devices";
import { DesktopServers } from "./-desktop-servers";
import { LinkedLibraries } from "./-linked-libraries";
import { NetworkAccess } from "./-network-access";
import { LeaveConnection, OwnConnection } from "./-own-connection";
import { muted, ServerAddresses } from "./-server-addresses";

export const route = defineRoute("/settings/connections/")
  .config({ mode: "ssr" })
  // Remote access configuration is read by administrators' browsers, never while rendering.
  .loader(() => ({ requestedAt: Date.now() }))
  .head(() => ({ meta: [{ title: "Connections — Tofu" }] }))
  .page(({ requestedAt }) => {
    const session = useAtomValue(sessionAtom);
    const administer = session?.capabilities.administer === true;
    const [state, setState] = useState<ConnectionsState | null>(null);
    const [error, setError] = useState<string | null>(null);
    // Only the latest read may update the page: a slower earlier response is discarded.
    const latestRead = useRef(0);
    const reload = useCallback(async () => {
      latestRead.current += 1;
      const read = latestRead.current;
      const { data, error: failure } = await api.connections.get();
      if (read !== latestRead.current) {
        return;
      }
      if (failure) {
        setError(errorMessage(failure, "Unable to read connections"));
        return;
      }
      setError(null);
      setState(data);
    }, []);
    // The loader epoch invalidates privileged browser reads after a successful route refresh.
    const loadConnections = useMountedLoad<HTMLDivElement>(
      [administer, requestedAt],
      async (signal) => {
        if (!administer) {
          return;
        }
        signal.addEventListener("abort", () => {
          latestRead.current += 1;
        });
        await reload();
      },
    );
    if (!session) {
      return <SettingsSkeleton label="Checking your session" />;
    }
    if (!administer) {
      return <OwnConnection session={session} />;
    }
    return (
      <div className="flex flex-col gap-6" ref={loadConnections}>
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {state ? (
          <>
            {state.container ? (
              <Alert>
                <AlertDescription>
                  This container answers on its published port. To use a domain name or HTTPS, put a
                  reverse proxy in front of it and set TOFU_PUBLIC_URL to that address.
                </AlertDescription>
              </Alert>
            ) : (
              <NetworkAccess onChanged={reload} session={session} state={state} />
            )}
            <ServerAddresses state={state} />
          </>
        ) : (
          <SettingsSkeleton label="Loading network access" />
        )}
        <LeaveConnection caller={session.caller} />
        <AuthorizedDevices session={session} state={state} />
        {session.capabilities.hostNative ? <DesktopServers /> : null}
        <LinkedLibraries />
        <p className={muted}>
          Devices need both a working connection and an invitation.
          {state?.container
            ? " An owner can read, change and delete every file this container can, so give owner access only to people you trust with them."
            : " Turning off remote access keeps your local files and downloads."}
        </p>
      </div>
    );
  });

export type ConnectionsState = NonNullable<Awaited<ReturnType<typeof api.connections.get>>["data"]>;
