import type { ErrorProps } from "@teyik0/furin";
import { AlertCircleIcon } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "../components/ui/alert";
import { Button } from "../components/ui/button";

export const PageError = ({ reset }: ErrorProps) => (
  <main className="@container/main flex h-svh min-h-0 min-w-0 flex-none flex-col gap-3 overflow-hidden px-5 py-0 max-md:px-3 md:h-[calc(100svh-16px)]">
    <Alert className="text-destructive shrink-0 border-(--danger-border) bg-(--danger-soft)">
      <AlertCircleIcon />
      <AlertTitle>Unable to load this page</AlertTitle>
      <AlertDescription className="flex items-center justify-between gap-3">
        <p>The data could not be loaded.</p>
        <Button onClick={reset} variant="outline">
          Retry
        </Button>
      </AlertDescription>
    </Alert>
  </main>
);
