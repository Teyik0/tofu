import { defineRoute } from "@teyik0/furin";
import { useAtomValue } from "jotai";

import { AccessRequired, SettingsSkeleton } from "../../components/access-required";
import { SidebarToggle } from "../../components/sidebar-toggle";
import { sessionAtom } from "../../state/workspace";
import { TransmissionWorkspace } from "./-workspace";

export const route = defineRoute("/transmission/")
  .config({ mode: "ssr" })
  .head(() => ({ meta: [{ title: "Transmission — Tofu" }] }))
  .page(() => {
    const session = useAtomValue(sessionAtom);
    if (!session) {
      return (
        <main className="px-5 pb-6">
          <header className="flex h-[74px] shrink-0 items-center">
            <SidebarToggle />
          </header>
          <SettingsSkeleton label="Checking your session" />
        </main>
      );
    }
    if (!session.capabilities.manage) {
      return (
        <main className="px-5 pb-6">
          <header className="flex h-[74px] shrink-0 items-center">
            <SidebarToggle />
          </header>
          <AccessRequired
            description={`Transmission torrents on ${session.server.name} are managed by its managers.`}
            title="Management access required"
          />
        </main>
      );
    }
    return <TransmissionWorkspace />;
  });
