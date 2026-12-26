import type {
  AniListEntry,
  AniListMedia,
  AniListState,
} from "../../api/modules/anilist/helpers/types";
import { AniListIcon } from "../../components/anilist/icon";
import { Alert, AlertDescription } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../components/ui/empty";
import { Skeleton } from "../../components/ui/skeleton";
import type { useAsyncAction } from "../../hooks/use-async-action";
import { AnimeCard, AnimeRow } from "./-library-cards";
import type { useAniListCatalog } from "./hooks/-use-anilist-catalog";

const gridClass =
  "group/media-grid grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] gap-x-10 gap-y-7 data-[view=compact]:grid-cols-[repeat(auto-fill,minmax(124px,1fr))] data-[view=list]:grid-cols-[minmax(0,1fr)] data-[view=compact]:gap-x-4 data-[view=compact]:gap-y-[22px] data-[view=list]:gap-2 max-[851px]:grid-cols-[repeat(auto-fill,minmax(130px,1fr))] max-[851px]:gap-x-4 max-[851px]:gap-y-6";

export function LibraryResults({
  state,
  browsing,
  catalog,
  entries,
  actions,
  view,
  now,
  openMedia,
  openSettings,
}: {
  state: AniListState;
  browsing: boolean;
  catalog: ReturnType<typeof useAniListCatalog>;
  entries: (AniListMedia | AniListEntry)[];
  actions: ReturnType<typeof useAsyncAction>;
  view: "cards" | "compact" | "list";
  now: number;
  openMedia: (entry: AniListMedia) => void;
  openSettings: () => void;
}) {
  const { busy, error } = actions;
  const filtered = browsing || state.entries.length > 0;
  const Item = view === "list" ? AnimeRow : AnimeCard;
  return (
    <>
      {" "}
      {error || (!browsing && state.refreshError) || catalog.error ? (
        <Alert>
          <AlertDescription>
            {catalog.error ?? error ?? state.refreshError ?? "Unable to load AniList"}
          </AlertDescription>
        </Alert>
      ) : null}
      {catalog.loading || (!browsing && busy && !state.entries.length) ? (
        <div aria-label="Loading anime" className={gridClass} role="status">
          {["first", "second", "third", "fourth", "fifth"].map((placeholder) => (
            <Skeleton className="aspect-[5/7] w-full" key={placeholder} />
          ))}
        </div>
      ) : entries.length ? (
        <div className={gridClass} data-view={view}>
          {entries.map((entry) => (
            <Item entry={entry} key={entry.mediaId} now={now} onOpen={() => openMedia(entry)} />
          ))}
        </div>
      ) : (
        <Empty className="border-border min-h-[350px] border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <AniListIcon />
            </EmptyMedia>
            <EmptyTitle>
              {filtered ? "No anime match your filters" : "Bring your AniList into Tofu"}
            </EmptyTitle>
            <EmptyDescription>
              {filtered
                ? "Try another title or clear a filter."
                : "Connect your account or enter a public username in Settings. Watching and Plan to Watch appear by default."}
            </EmptyDescription>
          </EmptyHeader>
          {filtered ? null : <Button onClick={() => openSettings()}>Connect AniList</Button>}
        </Empty>
      )}
      {browsing && catalog.data?.hasNextPage ? (
        <div className="flex min-h-10 items-center justify-center" ref={catalog.end}>
          {catalog.error ? (
            <Button disabled={catalog.loadingMore} onClick={catalog.loadMore} variant="outline">
              {catalog.loadingMore ? "Loading…" : "Retry loading anime"}
            </Button>
          ) : (
            <span className="text-muted-foreground text-sm" role="status">
              {catalog.loadingMore ? "Loading more anime…" : ""}
            </span>
          )}
        </div>
      ) : null}
    </>
  );
}
