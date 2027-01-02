import { useMutation } from "@teyik0/furin/client";
import { cn } from "cn";
import { useAtomValue } from "jotai";
import { ExternalLinkIcon, HeartIcon } from "lucide-react";
import type { CSSProperties } from "react";
import { useState } from "react";

import type { AniListEntry, AniListMedia } from "../../api/modules/anilist/helpers/types";
import { ActionTooltip } from "../../components/action-tooltip";
import { AniListCover } from "../../components/anilist/cover";
import { Button, buttonVariants } from "../../components/ui/button";
import { DialogDescription, DialogTitle } from "../../components/ui/dialog";
import { useAsyncAction } from "../../hooks/use-async-action";
import { api } from "../../lib/client";
import { sessionAtom } from "../../state/workspace";
import { ErrorAlert } from "./-list-editor";
import type { useAniListEditor } from "./hooks/-use-anilist-editor";

export function EpisodeHeader({
  entry,
  authenticated,
  model,
  available,
}: {
  entry: AniListMedia | AniListEntry;
  authenticated: boolean;
  available: number | null;
  model: ReturnType<typeof useAniListEditor>;
}) {
  const { editor, setEditor } = model;
  // The host opens AniList itself only for its own window; elsewhere the link opens here.
  const hostNative = useAtomValue(sessionAtom)?.capabilities.hostNative === true;
  const openAnime = useMutation(api.anilist.open.post);
  const setFavourite = useMutation((enabled: boolean) =>
    api.anilist.entries({ mediaId: entry.mediaId }).favourite.put({ enabled }),
  );
  const { busy, error, action } = useAsyncAction("Unable to update this anime");
  const [notice, setNotice] = useState<string | null>(null);
  const listed = "progress" in entry;
  return (
    <>
      {" "}
      {/* Without a banner, AniList-style blurred cover art keeps the header from looking empty. */}
      <div
        className="relative h-[200px] shrink-0 overflow-hidden bg-[linear-gradient(120deg,var(--secondary),var(--card))] before:absolute before:inset-0 before:bg-(image:--anime-banner) before:bg-cover before:bg-center before:content-[''] after:absolute after:-inset-px after:bg-[linear-gradient(0deg,var(--card)_15%,transparent_80%)] after:content-[''] data-[source=cover]:before:-inset-10 data-[source=cover]:before:opacity-55 data-[source=cover]:before:blur-[32px] data-[source=cover]:before:saturate-[1.3] max-[560px]:h-[145px]"
        data-source={entry.bannerImage ? "banner" : entry.coverImage ? "cover" : "none"}
        style={
          entry.bannerImage || entry.coverImage
            ? ({
                "--anime-banner": `url(${JSON.stringify(entry.bannerImage ?? entry.coverImage)})`,
              } as CSSProperties)
            : undefined
        }
      />
      <div className="relative -mt-[120px] flex shrink-0 items-end gap-6 px-10 pb-[22px] max-[850px]:px-6 max-[700px]:flex-wrap max-[700px]:gap-y-[14px] max-[560px]:gap-x-[15px]">
        <div className="bg-muted [&>svg]:text-muted-foreground grid aspect-[2/3] w-[120px] shrink-0 place-items-center overflow-hidden rounded-[5px] shadow-[0_4px_20px_color-mix(in_srgb,var(--foreground)_16%,transparent)] max-[560px]:w-[75px] [&_img]:size-full [&_img]:object-cover [&>svg]:size-8">
          <AniListCover src={entry.coverImage} />
        </div>
        <div className="min-w-0 flex-1 pb-1 [text-shadow:0_1px_14px_var(--card)] max-[700px]:basis-[calc(100%-144px)]">
          <span className="text-muted-foreground mb-[5px] block text-[10px] font-bold tracking-[1.5px]">
            {entry.format?.replaceAll("_", " ") ?? "ANIME"} · {entry.seasonYear ?? "—"}
          </span>
          <DialogTitle className="!mb-1.5 !text-[22px] leading-[1.35] !font-semibold wrap-anywhere max-[560px]:!text-[18px]">
            {entry.title}
          </DialogTitle>
          <DialogDescription className="text-[12px]/5">
            <span>{listed ? entry.progress : "—"}</span> / {entry.episodes ?? "—"} episodes watched
            · {available ?? "—"} with releases
          </DialogDescription>
        </div>
        <div className="flex shrink-0 gap-2 max-[700px]:ml-auto">
          <Button
            aria-label={editor?.isFavourite ? "Remove from favourites" : "Add to favourites"}
            aria-pressed={editor?.isFavourite ?? false}
            className="aria-pressed:text-destructive"
            disabled={
              busy ||
              model.loading ||
              !authenticated ||
              !editor ||
              editor.isFavourite === null ||
              editor.isFavouriteBlocked === true
            }
            onClick={() =>
              action(async () => {
                const favouriteResult = await setFavourite.mutateAsync(!editor?.isFavourite);
                if (favouriteResult && "isFavourite" in favouriteResult) {
                  setEditor((current) =>
                    current ? { ...current, isFavourite: favouriteResult.isFavourite } : current,
                  );
                  setNotice(
                    favouriteResult.isFavourite
                      ? "Added to AniList favourites."
                      : "Removed from AniList favourites.",
                  );
                }
              })
            }
            size="icon-lg"
            title={authenticated ? "AniList favourite" : "Connect AniList to favourite this anime"}
            variant={editor?.isFavourite ? "secondary" : "outline"}
          >
            <HeartIcon fill={editor?.isFavourite ? "currentColor" : "none"} />
          </Button>
          {entry.siteUrl ? (
            <ActionTooltip>
              <a
                aria-label={`Open ${entry.title} on AniList`}
                className={cn(
                  buttonVariants({ size: "icon-lg", variant: "outline" }),
                  "max-[560px]:hidden",
                )}
                href={entry.siteUrl}
                onClick={(event) => {
                  if (!hostNative) {
                    return;
                  }
                  event.preventDefault();
                  const url = event.currentTarget.href;
                  action(async () => {
                    await openAnime.mutateAsync({ url });
                  });
                }}
                rel="noopener noreferrer"
                target="_blank"
              >
                <ExternalLinkIcon />
              </a>
            </ActionTooltip>
          ) : null}
        </div>
      </div>
      <ErrorAlert message={error} />
      {notice ? (
        <p className="text-primary text-[12px]" role="status">
          {notice}
        </p>
      ) : null}
    </>
  );
}
