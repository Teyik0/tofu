import { closeSync, constants, fstatSync, openSync, read } from "node:fs";
import { resolve } from "node:path";

import { Effect, Result } from "effect";

/** A seed store never creates, truncates, writes or removes its backing files. */
export class ReadonlyStore {
  private readonly chunkLength: number;
  private readonly length: number;
  private readonly files: { path: string; offset: number; length: number }[];
  private readonly handles = new Map<string, { fd: number; mtimeMs: number; readers: number }>();
  private active = 0;
  private closed = false;
  private readonly closing: ((error: Error | null) => void)[] = [];

  constructor(
    chunkLength: number,
    options: {
      length: number;
      path: string;
      files: { path: string; length: number; offset: number }[];
    },
  ) {
    this.chunkLength = chunkLength;
    this.length = options.length;
    this.files = options.files.map((file) => ({
      length: file.length,
      offset: file.offset,
      path: resolve(options.path, file.path),
    }));
  }

  get(
    index: number,
    { offset, length }: { offset: number; length: number },
    cb: (error: Error | null, data?: Buffer) => void,
  ) {
    const chunkSize = Math.min(this.chunkLength, this.length - index * this.chunkLength);
    if (
      // biome-ignore lint/suspicious/noUnnecessaryConditions: Native close callbacks mutate the store lifecycle.
      this.closed ||
      !Number.isInteger(index) ||
      index < 0 ||
      chunkSize <= 0 ||
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 0 ||
      offset + length > chunkSize
    ) {
      queueMicrotask(() => cb(new Error("Invalid or closed read-only storage range")));
      return;
    }
    const start = index * this.chunkLength + offset;
    const end = start + length;
    const buffer = Buffer.alloc(length);
    let low = 0;
    let high = this.files.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const file = this.files[middle];
      if (!file) {
        break;
      }
      if (file.offset + file.length <= start) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    this.active += 1;
    let next = low;
    const complete = (error: Error | null) => {
      this.active -= 1;
      cb(error, error ? undefined : buffer);
      this.finishClose();
    };
    const advance = () => {
      let file = this.files[next];
      next += 1;
      while (file && file.length === 0) {
        file = this.files[next];
        next += 1;
      }
      if (!file || file.offset >= end) {
        complete(null);
        return;
      }
      const opened = Effect.runSync(
        Effect.result(
          Effect.try(() => {
            let handle = this.handles.get(file.path);
            if (!handle) {
              // O_NOFOLLOW closes the final-component symlink race after path validation.
              // biome-ignore lint/suspicious/noBitwiseOperators: Native filesystem open flags are bit masks.
              const fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
              handle = { fd, mtimeMs: Number.NaN, readers: 0 };
              this.handles.set(file.path, handle);
              handle.mtimeMs = fstatSync(fd).mtimeMs;
            }
            const current = fstatSync(handle.fd);
            if (
              !current.isFile() ||
              current.size !== file.length ||
              current.mtimeMs !== handle.mtimeMs
            ) {
              throw new Error("Shared data changed; verify the torrent before resuming");
            }
            handle.readers += 1;
            return handle;
          }),
        ),
      );
      if (Result.isFailure(opened)) {
        complete(
          opened.failure instanceof Error ? opened.failure : new Error(String(opened.failure)),
        );
        return;
      }
      const from = Math.max(start, file.offset);
      const count = Math.min(end, file.offset + file.length) - from;
      let done = 0;
      const consume = () => {
        read(
          opened.success.fd,
          buffer,
          from - start + done,
          count - done,
          from - file.offset + done,
          // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Handle short reads and descriptor ownership within the native callback.
          (error, bytes) => {
            if (error || bytes === 0) {
              opened.success.readers -= 1;
              complete(error ?? new Error("Shared data ended before the requested range"));
              return;
            }
            done += bytes;
            if (done < count) {
              consume();
            } else {
              opened.success.readers -= 1;
              if (this.handles.size > 64) {
                for (const [path, handle] of this.handles) {
                  if (handle.readers === 0) {
                    const closed = Effect.runSync(
                      Effect.result(Effect.try(() => closeSync(handle.fd))),
                    );
                    this.handles.delete(path);
                    if (Result.isFailure(closed)) {
                      complete(new Error("Unable to close shared data storage"));
                      return;
                    }
                    break;
                  }
                }
              }
              advance();
            }
          },
        );
      };
      consume();
    };
    advance();
  }

  close(callback: (error: Error | null) => void) {
    this.closed = true;
    this.closing.push(callback);
    this.finishClose();
  }

  private finishClose() {
    if (
      // biome-ignore lint/suspicious/noUnnecessaryConditions: Close calls and pending native reads mutate this state.
      !this.closed ||
      this.active > 0
    ) {
      return;
    }
    let error: Error | null = null;
    for (const handle of this.handles.values()) {
      const closed = Effect.runSync(Effect.result(Effect.try(() => closeSync(handle.fd))));
      if (Result.isFailure(closed)) {
        error ??= new Error(String(closed.failure));
      }
    }
    this.handles.clear();
    for (const callback of this.closing.splice(0)) {
      callback(error);
    }
  }
}
