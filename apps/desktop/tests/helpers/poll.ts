export async function waitFor<T>(
  read: () => T | Promise<T>,
  ready: (value: T) => boolean,
  timeout?: number,
): Promise<T> {
  const deadline = Date.now() + (timeout ?? 15_000);
  const text = (value: unknown) =>
    JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item));
  let last: T | undefined;
  let previous: string | undefined;
  let changes = 0;
  let changedAt = Date.now();
  while (Date.now() < deadline) {
    // biome-ignore lint/performance/noAwaitInLoops: Each observation must follow the previous one.
    last = await read();
    if (ready(last)) {
      return last;
    }
    const value = text(last);
    if (value !== previous) {
      previous = value;
      changes += 1;
      changedAt = Date.now();
    }
    await Bun.sleep(50);
  }
  throw new Error(
    `Timed out waiting for application state. It had ${changes} different values, the last one for ${Date.now() - changedAt} ms: ${previous}`,
  );
}
