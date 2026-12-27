import { useQuery } from "@teyik0/furin/client";
import { Link } from "@teyik0/furin/link";
import { cn } from "cn";
import { useAtomValue } from "jotai";

import { DestinationIcon } from "../../../../components/destinations/destination-icon";
import { bytes, percent, torrentStatusLabel } from "../../../../components/format";
import { SidebarToggle } from "../../../../components/sidebar-toggle";
import { StatusGlyph } from "../../../../components/status-glyph";
import { Progress } from "../../../../components/ui/progress";
import { api } from "../../../../lib/client";
import { errorMessage } from "../../../../lib/errors";
import { sessionAtom } from "../../../../state/workspace";
import { RemoteTorrentDetail } from "./-torrent-detail";

// Same column as the local library: fixed height, its own scroll areas.
const mainClass =
  "@container/main flex h-svh min-h-0 min-w-0 flex-none flex-col gap-3 overflow-hidden px-5 py-0 max-md:px-3 md:h-[calc(100svh-16px)]";

interface RemoteThreadProps {
  requested: string | undefined;
  serverId: string;
  threadId: string;
}

export function RemoteThread(props: RemoteThreadProps) {
  const session = useAtomValue(sessionAtom);
  if (!session?.capabilities.hostNative) {
    return (
      <main className={mainClass}>
        <header className="flex h-[74px] shrink-0 items-center">
          <SidebarToggle />
        </header>
        <p className="p-6" role={session ? "alert" : "status"}>
          {session
            ? "Remote threads are available in the desktop owner's window."
            : "Confirming desktop access…"}
        </p>
      </main>
    );
  }
  return <RemoteThreadContents {...props} />;
}

function RemoteThreadContents({ requested, serverId, threadId }: RemoteThreadProps) {
  const { data, error } = useQuery(api.desktop.servers({ id: serverId }).state.get.live());
  const state = error ? null : data;
  const snapshot = state?.connection === "ready" ? state.snapshot : null;
  const thread = snapshot?.threads.find((item) => item.id === threadId);
  if (!(snapshot && thread)) {
    let message = "Connecting to the server…";
    if (error) {
      message = errorMessage(error, "Unable to read this server");
    } else if (snapshot) {
      message = `This thread does not exist on ${snapshot.server.name}.`;
    } else if (state?.connection === "unauthorized") {
      message = "Access to this server is required.";
    } else if (state?.connection === "offline") {
      message = "This server is unavailable. Other servers remain accessible.";
    }
    return (
      <main className={mainClass}>
        <header className="flex h-[74px] shrink-0 items-center">
          <SidebarToggle />
        </header>
        <p className="p-6" role={error || snapshot ? "alert" : "status"}>
          {message}
        </p>
      </main>
    );
  }
  const torrents = snapshot.torrents.filter((torrent) => torrent.destinationId === thread.id);
  const selected = torrents.find((torrent) => torrent.id === requested);
  return (
    <main className={mainClass}>
      <header className="flex h-[74px] shrink-0 items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3">
          <SidebarToggle />
          <span
            aria-hidden="true"
            className="text-primary grid size-9 shrink-0 place-items-center rounded-[10px] border border-(--line) bg-(--panel) shadow-[inset_0_1px_0_var(--highlight)] [&>svg]:size-[18px]"
          >
            <DestinationIcon name={thread.icon} />
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <h1 className="overflow-hidden text-[17px]/[22px] text-ellipsis whitespace-nowrap">
              {thread.name}
            </h1>
            <span className="text-muted-foreground overflow-hidden font-mono text-[11.5px] text-ellipsis whitespace-nowrap">
              On {snapshot.server.name} · Read-only
            </span>
          </div>
        </div>
      </header>
      <div
        className={cn(
          "m-5 grid min-h-0 flex-1 gap-4 overflow-y-auto",
          requested && "lg:grid-cols-2",
        )}
      >
        <section
          aria-label={`${thread.name} torrents on ${snapshot.server.name}`}
          className="border-border min-h-0 overflow-y-auto rounded-xl border"
        >
          {torrents.length === 0 ? (
            <p className="text-muted-foreground p-6">No torrents in this thread.</p>
          ) : (
            <ul className="divide-border divide-y">
              {torrents.map((torrent) => (
                <li key={`${serverId}:${torrent.id}`}>
                  <Link
                    aria-current={requested === torrent.id ? "true" : undefined}
                    className={cn(
                      "hover:bg-accent focus-visible:outline-ring flex items-center gap-4 p-4 transition-colors focus-visible:outline-2",
                      requested === torrent.id && "bg-accent",
                    )}
                    params={{ serverId, threadId }}
                    resetScroll={false}
                    search={{ torrent: torrent.id }}
                    to="/thread/:serverId/:threadId"
                  >
                    <StatusGlyph progress={torrent.progress} size={34} status={torrent.status} />
                    <div className="flex min-w-0 flex-1 flex-col gap-2">
                      <strong className="block truncate text-sm" title={torrent.name}>
                        {torrent.name}
                      </strong>
                      <div className="text-muted-foreground flex flex-wrap justify-between gap-2 text-xs">
                        <span>{torrentStatusLabel(torrent)}</span>
                        <span>
                          {percent(torrent.progress)} · {bytes(torrent.length)}
                        </span>
                      </div>
                      <Progress
                        aria-label={`Transfer progress for ${torrent.name}`}
                        value={torrent.progress === null ? null : torrent.progress * 100}
                      />
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
        {!!requested && (
          <aside
            aria-label="Torrent details"
            className="border-border min-h-0 overflow-y-auto rounded-xl border p-5"
          >
            <Link
              className="text-muted-foreground mb-5 inline-flex text-sm underline-offset-4 hover:underline"
              params={{ serverId, threadId }}
              resetScroll={false}
              search={{ torrent: undefined }}
              to="/thread/:serverId/:threadId"
            >
              Close details
            </Link>
            {selected ? (
              <RemoteTorrentDetail
                key={`${serverId}:${threadId}:${selected.id}`}
                serverId={serverId}
                threadId={threadId}
                torrentId={selected.id}
              />
            ) : (
              <p role="alert">This torrent does not exist in this thread.</p>
            )}
          </aside>
        )}
      </div>
    </main>
  );
}
