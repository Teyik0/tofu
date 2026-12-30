import { useMutation } from "@teyik0/furin/client";
import { useState } from "react";

import { torrentCount } from "../lib/bulk-report";
import { api } from "../lib/client";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";

type SeedingChange = NonNullable<Parameters<typeof api.seeding.preview.post>[0]>;

interface Impact {
  pause: number;
  remove: number;
}

const verbs = {
  category: "Save",
  "delete-category": "Delete tab",
  move: "Move",
  settings: "Save",
} satisfies Record<SeedingChange["change"], string>;

function wording({ pause, remove }: Impact) {
  const stopping =
    pause > 0
      ? `${torrentCount(pause)} ${pause === 1 ? "stops" : "stop"} seeding and ${pause === 1 ? "stays" : "stay"} in the list.`
      : "";
  if (remove === 0) {
    return { action: `stop ${pause}`, description: stopping, title: "Stop seeding now?" };
  }
  const leaving = `Up to ${torrentCount(remove)} ${remove === 1 ? "leaves" : "leave"} the list. ${remove === 1 ? "Its" : "Their"} files stay.`;
  return {
    action: `remove up to ${remove}`,
    description: `${leaving} ${stopping}`.trim(),
    title: "Remove torrents from the list?",
  };
}

export function useSeedingConfirmation() {
  const preview = useMutation(api.seeding.preview.post);
  const [pending, setPending] = useState<{
    answer: (confirmed: boolean) => void;
    change: SeedingChange["change"];
    impact: Impact;
  } | null>(null);
  const seedingImpact = async (change: SeedingChange): Promise<Impact | null> => {
    const impact = await preview.mutateAsync(change);
    if (!(impact && "remove" in impact)) {
      throw new Error("Unable to check which torrents this change reaches");
    }
    return impact.pause + impact.remove > 0 ? impact : null;
  };
  const confirmSeeding = async (change: SeedingChange) => {
    const impact = await seedingImpact(change);
    if (!impact) {
      return true;
    }
    const { promise, resolve } = Promise.withResolvers<boolean>();
    setPending({ answer: resolve, change: change.change, impact });
    return await promise;
  };
  const answer = (confirmed: boolean) => {
    pending?.answer(confirmed);
    setPending(null);
  };
  const text = pending && wording(pending.impact);
  const confirmation =
    pending && text ? (
      <AlertDialog
        onOpenChange={(open) => {
          if (!open) {
            answer(false);
          }
        }}
        open
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{text.title}</AlertDialogTitle>
            <AlertDialogDescription>{text.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              onClick={() => answer(true)}
              type="button"
              variant={pending.impact.remove > 0 ? "destructive" : "default"}
            >
              {verbs[pending.change]} and {text.action}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    ) : null;
  return { confirmation, confirmSeeding, seedingImpact };
}
