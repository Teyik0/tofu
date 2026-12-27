import { useRouter } from "@teyik0/furin/link";
import { useAtom } from "jotai";

import type { LiveState } from "../api/modules/torrents/helpers/projection";
import { useLibraryRefresh } from "../hooks/use-library-refresh";
import { showDestination, showTorrent } from "../lib/navigation";
import { modalAtom } from "../state/workspace";
import { AutomationCenter } from "./automation/automation-center";
import { DeleteDestinationModal } from "./modals/delete-destination-modal";
import type { FormModalKind } from "./modals/modal";
import { Modal } from "./modals/modal";

function operationKey(modal: FormModalKind) {
  if ("torrent" in modal) {
    return `${modal.type}:${modal.torrent.id}`;
  }
  if ("torrents" in modal) {
    return `${modal.type}:${modal.torrents[0]?.id}:${modal.torrents.length}`;
  }
  if (modal.type === "destination") {
    return `destination:${modal.destination?.id ?? "new"}`;
  }
  if (modal.type === "add") {
    return `add:${modal.destinationId}`;
  }
  return `drop:${modal.files.map((file) => `${file.name}:${file.size}:${file.lastModified}`).join("|")}`;
}

export function WorkspaceDialogs({
  dashboard,
  activeDestination,
}: {
  dashboard: LiveState;
  activeDestination: string | null;
}) {
  const router = useRouter();
  const refreshLibrary = useLibraryRefresh();
  const [modal, open] = useAtom(modalAtom);
  const close = () => open(null);
  const done = async (id: string | null, destinationId: string | null) => {
    if (id) {
      await showTorrent(router, dashboard.server.id, destinationId ?? activeDestination, id);
    } else if (
      modal?.type === "remove" &&
      modal.torrents.some((torrent) => torrent.id === router.search.torrent)
    ) {
      await showTorrent(router, dashboard.server.id, activeDestination, undefined);
    } else if (modal && ("torrent" in modal || "torrents" in modal)) {
      await refreshLibrary();
    } else {
      await showDestination(router, dashboard.server.id, destinationId, activeDestination);
    }
  };

  if (modal === null) {
    return null;
  }
  if (modal.type === "automation") {
    return (
      <AutomationCenter
        close={close}
        dashboard={dashboard}
        destinationId={modal.destinationId}
        key={`${modal.destinationId}:${modal.section}`}
        section={modal.section}
      />
    );
  }
  if (modal.type === "deleteDestination") {
    return (
      <DeleteDestinationModal
        activeDestination={activeDestination}
        cancel={close}
        close={close}
        data={dashboard}
        destination={modal.destination}
        done={done}
      />
    );
  }
  return (
    <Modal
      activeDestination={activeDestination}
      close={close}
      data={dashboard}
      done={done}
      key={operationKey(modal)}
      modal={modal}
    />
  );
}
