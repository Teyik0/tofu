import type { Engine, ReadRange, Result } from "@zigtorrent/sdk";

/** Reads authenticated, physically flushed chunks, including ignored-file sidecars. */
export function zigTorrentStream(engine: Engine, handle: number, range: ReadRange) {
  let offset = range.offset_bytes;
  let remaining = range.length_bytes;
  let cancelled = false;
  let reservation: bigint | undefined;
  const release = async () => {
    if (reservation === undefined) {
      return { data: false, error: null } as const;
    }
    const token = reservation;
    reservation = undefined;
    return await engine.release_range(handle, token);
  };
  return new ReadableStream<Uint8Array>({
    async cancel() {
      cancelled = true;
      const result = await release();
      if (result.error) {
        return Promise.reject(result.error);
      }
    },
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: A pull owns its reservation through admission, fence, read and release.
    async pull(controller) {
      if (remaining === 0) {
        controller.close();
        return;
      }
      const length = Math.min(65_536, remaining);
      const reserved = await engine.reserve_range(handle, {
        file_index: range.file_index,
        length_bytes: BigInt(length),
        lookahead_bytes: 16 * 1024 * 1024,
        offset_bytes: offset,
        ttl_ms: 90_000,
      });
      if (reserved.error) {
        controller.error(reserved.error);
        return;
      }
      // A reservation the engine refused carries its failure in the snapshot.
      if (reserved.data.error) {
        controller.error(reserved.data.error);
        return;
      }
      reservation = reserved.data.token;
      if (cancelled) {
        const released = await release();
        if (released.error) {
          controller.error(released.error);
        }
        return;
      }
      let fence = await engine.request_read_fence(handle, reservation);
      const deadline = Date.now() + 90_000;
      while (
        !(cancelled || fence.error) &&
        fence.data.status === "pending" &&
        Date.now() < deadline
      ) {
        // biome-ignore lint/performance/noAwaitInLoops: Observe the physical fence without saturating the SDK command queue.
        await Bun.sleep(25);
        fence = await engine.read_fence(handle, fence.data.ticket);
      }
      let bytes: Result<Uint8Array> | undefined;
      if (!(cancelled || fence.error) && fence.data.status === "ready") {
        bytes = await engine.read_reserved(handle, {
          fence: fence.data.ticket,
          length_bytes: BigInt(length),
          offset_bytes: offset,
          reservation: reserved.data.token,
        });
      }
      const released = await release();
      if (cancelled) {
        return;
      }
      const error = fence.error ?? bytes?.error ?? released.error;
      if (error || !bytes || bytes.error) {
        controller.error(error ?? new Error("The torrent read fence did not become ready"));
        return;
      }
      offset += BigInt(bytes.data.length);
      remaining -= bytes.data.length;
      controller.enqueue(bytes.data);
    },
  });
}
