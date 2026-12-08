import { useMutation } from "@teyik0/furin/client";
import { Link } from "@teyik0/furin/link";
import { ChevronDownIcon, ListFilterIcon, UserRoundIcon } from "lucide-react";
import { useState } from "react";

import type { AniListState } from "../../api/modules/anilist/helpers/types";
import { ActionTooltip } from "../../components/action-tooltip";
import { AniListIcon } from "../../components/anilist/icon";
import { aniListStatusLabel, aniListStatusLabels } from "../../components/anilist/status";
import { SidebarToggle } from "../../components/sidebar-toggle";
import { Button } from "../../components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu";
import type { useAsyncAction } from "../../hooks/use-async-action";
import { api } from "../../lib/client";
import { useRefresh } from "../../lib/navigation";
import { genreMenuClass } from "./-browse-filters";

export const pageHeaderClass =
  "mx-auto mt-0 mb-5 flex h-auto min-h-20 w-full max-w-[1140px] shrink-0 items-center justify-between gap-4 bg-background px-6 pt-5 pb-0 max-[851px]:px-5 max-[561px]:mb-[22px] max-[561px]:flex-wrap max-[561px]:gap-2.5";
export const pageBodyClass =
  "m-auto flex max-w-[1140px] flex-col gap-[30px] px-6 pt-0 pb-9 max-[851px]:px-5 max-[851px]:pb-[25px]";
const navigationLinkClass =
  "relative inline-flex min-h-[38px] items-center py-2.5 font-medium text-[13px] text-muted-foreground! leading-[18px] after:absolute after:bottom-px after:left-0 after:hidden after:h-0.5 after:w-[18px] after:rounded-[2px] after:bg-primary after:content-[''] hover:text-foreground! focus-visible:rounded-[3px] focus-visible:outline-offset-4 aria-[current=page]:text-foreground! aria-[current=page]:after:block";

export function AniListHeader({
  state,
  actions,
  openSettings,
  path,
}: {
  actions: ReturnType<typeof useAsyncAction>;
  openSettings: () => void;
  path: string;
  state: AniListState;
}) {
  const refresh = useRefresh();
  const savePreferences = useMutation(api.anilist.preferences.put);
  const { busy, action } = actions;
  const statuses = new Set(state.visibleStatuses);
  const setStatuses = (visibleStatuses: AniListState["visibleStatuses"]) =>
    action(async () => {
      await savePreferences.mutateAsync({ visibleStatuses });
      await refresh();
    });
  const [failedAvatar, setFailedAvatar] = useState<string | null>(null);
  const avatar = state.avatarImage;

  return (
    <header className={pageHeaderClass}>
      <h1 className="sr-only">
        {path === "/anilist" ? "AniList library" : "AniList notifications"}
      </h1>
      <div className="flex min-w-0 items-center gap-3 max-[561px]:w-full [&>svg]:size-[30px] [&>svg]:shrink-0">
        <SidebarToggle className="md:hidden" />
        <AniListIcon />
        <nav
          aria-label="AniList pages"
          className="ml-[18px] flex items-center gap-6 max-[561px]:ml-1.5 max-[561px]:gap-5"
        >
          {(
            [
              ["/anilist", "Library"],
              ["/anilist/notifications", "Notifications"],
            ] as const
          ).map(([to, name]) => (
            <Link
              aria-current={path === to ? "page" : undefined}
              className={navigationLinkClass}
              key={to}
              to={to}
            >
              {name}
            </Link>
          ))}
        </nav>
      </div>
      <div className="flex min-w-0 items-center gap-2 max-[561px]:w-full">
        <div className="flex min-w-0 items-center gap-2 max-[561px]:mr-auto">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  aria-label={`Lists ${state.visibleStatuses.map(aniListStatusLabel).join(", ") || "None"}`}
                  className="[&>svg]:text-muted-foreground max-w-[260px] min-w-0 shrink gap-2 max-[851px]:max-w-[150px] max-[561px]:max-w-[220px] [&>span]:truncate"
                  size="lg"
                  variant="ghost"
                >
                  <ListFilterIcon aria-hidden="true" data-icon="inline-start" />
                  <span id="anilist-lists-value">
                    {state.visibleStatuses.length
                      ? state.visibleStatuses.map(aniListStatusLabel).join(", ")
                      : "Browse catalog"}
                  </span>
                  <ChevronDownIcon data-icon="inline-end" />
                </Button>
              }
            />
            <DropdownMenuContent align="start" className={genreMenuClass} sideOffset={10}>
              <DropdownMenuGroup>
                <DropdownMenuCheckboxItem
                  checked={!state.visibleStatuses.length}
                  disabled={busy}
                  onCheckedChange={() => setStatuses([])}
                >
                  None
                </DropdownMenuCheckboxItem>
                {aniListStatusLabels.map(({ value, label }) => (
                  <DropdownMenuCheckboxItem
                    checked={statuses.has(value)}
                    disabled={busy}
                    key={value}
                    onCheckedChange={(checked) =>
                      setStatuses(
                        checked
                          ? [...state.visibleStatuses, value]
                          : state.visibleStatuses.filter((item) => item !== value),
                      )
                    }
                  >
                    {label}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <ActionTooltip>
          <Button
            aria-label="AniList account settings"
            className="[&>svg]:text-muted-foreground rounded-full p-[3px]"
            onClick={openSettings}
            size="icon-lg"
            variant="ghost"
          >
            {avatar && failedAvatar !== avatar ? (
              // biome-ignore lint/a11y/noNoninteractiveElementInteractions: This handles a failed profile image request.
              <img
                alt=""
                className="block size-[30px] rounded-full object-cover"
                height={30}
                onError={() => setFailedAvatar(avatar)}
                src={avatar}
                width={30}
              />
            ) : (
              <UserRoundIcon />
            )}
          </Button>
        </ActionTooltip>
      </div>
    </header>
  );
}
