import type { WideEvent } from "evlog";

const codeIdentifier = /^[\w-]{1,64}$/u;

export const errorCounts = new Map<string, number>();

export function countErrors(event: WideEvent) {
  const operations = Array.isArray(event.operations) ? event.operations : [];
  for (const { component, error, level, operation } of [event, ...operations]) {
    if (level !== "error") {
      continue;
    }
    const cause = [error?.code, error?.cause?.code, error?.name].find(
      (value) => typeof value === "string" && codeIdentifier.test(value),
    );
    const signature = `${component}.${operation}.${cause ?? "unknown"}`;
    errorCounts.set(signature, (errorCounts.get(signature) ?? 0) + 1);
  }
}
