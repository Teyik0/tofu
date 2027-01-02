import { defineRoute } from "@teyik0/furin";
import { useAtomValue } from "jotai";
import { useState } from "react";

import { AccessRequired } from "@/components/access-required";
import { SidebarToggle } from "@/components/sidebar-toggle";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAsyncAction } from "@/hooks/use-async-action";
import { useAuthorizationPolling } from "@/hooks/use-authorization-polling";
import { useMountedLoad } from "@/hooks/use-mounted-load";
import { api } from "@/lib/client";
import { errorMessage } from "@/lib/errors";
import { useRefresh } from "@/lib/navigation";
import { dashboardAtom, sessionAtom } from "@/state/workspace";

import { aniListContext } from "./-context";
import { AniListHeader, pageBodyClass, pageHeaderClass } from "./-header";
import { LibrarySettings } from "./-library-settings";

export const route = defineRoute("/anilist")
  .config({ mode: "ssr" })
  // The account belongs to the server owner and is read by authorized browsers only.
  .loader(() => ({ requestedAt: Date.now() }))
  .layout(({ children, path, requestedAt }) => {
    const session = useAtomValue(sessionAtom);
    const dashboard = useAtomValue(dashboardAtom);
    const administer = session?.capabilities.administer === true;
    const refresh = useRefresh();
    const actions = useAsyncAction("Unable to update AniList");
    const [settings, setSettings] = useState(false);
    const [state, setState] = useState<React.ContextType<typeof aniListContext>>(null);
    const [error, setError] = useState<string | null>(null);
    const pollError = useAuthorizationPolling(
      administer && state?.anilist.authorizationPending === true && !settings,
      refresh,
    );

    // Privileged account and automation data load while the layout mounts and reload whenever the
    // loader epoch changes after a route refresh. The main element anchors this in the DOM: the
    // request aborts when it is replaced or when the layout leaves the screen.
    const loadAccount = useMountedLoad<HTMLElement>([administer, requestedAt], async (signal) => {
      if (!administer) {
        return;
      }
      try {
        const [anilist, automation] = await Promise.all([
          api.anilist.get({ fetch: { signal } }),
          api.automation.get({ fetch: { signal } }),
        ]);
        if (signal.aborted) {
          return;
        }
        if (anilist.error || automation.error) {
          setError(errorMessage(anilist.error ?? automation.error, "Unable to load AniList"));
          return;
        }
        setError(null);
        setState({
          anilist: anilist.data,
          automation: automation.data,
          openSettings: () => setSettings(true),
        });
      } catch (cause) {
        if (!signal.aborted) {
          setError(errorMessage(cause, "Unable to load AniList"));
        }
      }
    });

    if (session && !administer) {
      return (
        <main className={libraryClass}>
          <SidebarToggle className="absolute top-[21px] left-5 max-[561px]:top-[19px]" />
          <AccessRequired
            description={`AniList on ${session.server.name} belongs to its owner. Your playback here never changes their AniList account.`}
            title="AniList is managed by this server's owner"
          />
        </main>
      );
    }

    return (
      <main aria-busy={!(state || error)} className={libraryClass} ref={loadAccount}>
        <SidebarToggle className="absolute top-[21px] left-5 max-[561px]:top-[19px]" />
        {state ? (
          <AniListHeader
            actions={actions}
            openSettings={state.openSettings}
            path={path}
            state={state.anilist}
          />
        ) : (
          <header className={pageHeaderClass}>
            <Skeleton className="ml-10 h-6 w-28 @min-[1230px]/anilist:ml-0" />
            <Skeleton className="h-9 w-64" />
          </header>
        )}
        {error || actions.error || pollError ? (
          <div className={pageBodyClass}>
            <Alert>
              <AlertDescription>
                {error ?? actions.error ?? pollError}
                <Button
                  disabled={actions.busy}
                  onClick={() => actions.action(refresh)}
                  size="sm"
                  variant="link"
                >
                  Retry
                </Button>
              </AlertDescription>
            </Alert>
          </div>
        ) : null}
        {administer && state ? (
          <aniListContext.Provider value={state}>{children}</aniListContext.Provider>
        ) : null}
        {settings && state && dashboard ? (
          <LibrarySettings
            automationState={state.automation}
            close={() => setSettings(false)}
            dashboard={dashboard}
            state={state.anilist}
          />
        ) : null}
      </main>
    );
  });

const libraryClass =
  "@container/anilist relative h-svh min-h-0 overflow-auto bg-background md:h-[calc(100svh-18px)] text-foreground [--anilist-accent-foreground:var(--primary-foreground)] [--anilist-accent:var(--primary)]";
