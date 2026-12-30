import type { ReactNode } from "react";

import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

/** One line of text whose tooltip gives the full `text`, only while the line cuts it. */
export function TruncatedText({
  children,
  className,
  text,
}: {
  children?: ReactNode;
  className: string;
  text: string;
}) {
  return (
    <Tooltip
      onOpenChange={(open, { cancel, trigger }) => {
        if (open && trigger && trigger.scrollWidth <= trigger.clientWidth) {
          cancel();
        }
      }}
    >
      <TooltipTrigger className={className} render={<span />}>
        {children ?? text}
      </TooltipTrigger>
      <TooltipContent className="max-w-md wrap-anywhere" sideOffset={6}>
        {text}
      </TooltipContent>
    </Tooltip>
  );
}
