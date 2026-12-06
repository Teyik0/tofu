/** Stored text each cache last reconciled, so unchanged rows are not serialized again. */
const reconciled = new WeakMap<Map<string, unknown>, Map<string, string>>();

// Retain unchanged objects: background tasks use their identities to detect replacement or removal.
export function refreshRecords<Value>(
  cache: Map<string, Value>,
  rows: { id: string; value: string }[],
  decode: (value: string) => Value,
) {
  const seen = reconciled.get(cache) ?? new Map<string, string>();
  reconciled.set(cache, seen);
  const retained = new Set<string>();
  for (const row of rows) {
    retained.add(row.id);
    // A changed row may already match the object its writer cached, which keeps its identity.
    if (
      !(cache.has(row.id) && seen.get(row.id) === row.value) &&
      JSON.stringify(cache.get(row.id)) !== row.value
    ) {
      cache.set(row.id, decode(row.value));
    }
    seen.set(row.id, row.value);
  }
  for (const id of cache.keys()) {
    if (!retained.has(id)) {
      cache.delete(id);
    }
  }
  for (const id of seen.keys()) {
    if (!retained.has(id)) {
      seen.delete(id);
    }
  }
}
