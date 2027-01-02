import { cn } from "cn";

import { ActionTooltip } from "./action-tooltip";
import { SidebarTrigger, useSidebar } from "./ui/sidebar";

export function SidebarToggle({ className }: { className?: string }) {
  const { isMobile, open, openMobile } = useSidebar();
  return (
    <ActionTooltip>
      <SidebarTrigger
        aria-expanded={isMobile ? openMobile : open}
        aria-label="Toggle sidebar"
        className={cn(
          "text-muted-foreground! hover:text-foreground! size-8 shrink-0 aria-expanded:[&:not(:hover)]:bg-transparent [&>svg]:size-[18px]!",
          className,
        )}
      />
    </ActionTooltip>
  );
}
