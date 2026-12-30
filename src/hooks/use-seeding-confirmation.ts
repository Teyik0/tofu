import { useMutation } from "@teyik0/furin/client";
import { useRef } from "react";

import { api } from "../lib/client";

type SeedingChange = NonNullable<Parameters<typeof api.seeding.preview.post>[0]>;

function impact({ pause, remove }: { pause: number; remove: number }) {
  const leaving =
    remove > 0
      ? `Up to ${remove} ${remove === 1 ? "torrent leaves" : "torrents leave"} the list, ${remove === 1 ? "its" : "their"} files stay.`
      : null;
  const stopping =
    pause > 0
      ? `${pause} ${pause === 1 ? "torrent stops" : "torrents stop"} seeding now and ${pause === 1 ? "stays" : "stay"} in the list.`
      : null;
  return [leaving, stopping].filter((part) => part !== null).join(" ") || null;
}

export function useSeedingConfirmation() {
  const preview = useMutation(api.seeding.preview.post);
  const announced = useRef<string | null>(null);
  const seedingImpact = async (change: SeedingChange) => {
    const count = await preview.mutateAsync(change);
    return count && "remove" in count ? impact(count) : null;
  };
  const confirmSeeding = async (change: SeedingChange) => {
    const key = JSON.stringify(change);
    if (announced.current === key) {
      return;
    }
    const message = await seedingImpact(change);
    announced.current = key;
    if (message) {
      throw new Error(`Nothing is saved yet. ${message} Repeat the action to confirm.`);
    }
  };
  return { confirmSeeding, seedingImpact };
}
