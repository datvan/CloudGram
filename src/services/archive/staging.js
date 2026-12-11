import { lockArchiveTemp, recoverArchiveTemps } from "./archiveTemp.js";

// Small entries stay in memory and never touch the browser quota.
const MEMORY_LIMIT = 64 * 1024 * 1024;

const abortError = () =>
    new DOMException("Archive staging aborted", "AbortError");

export async function createArchiveStaging({
    requiredBytes,
    signal,
    storage = globalThis.navigator?.storage,
    locks = globalThis.navigator?.locks,
    memoryLimit = MEMORY_LIMIT,
}) {
    if (!Number.isSafeInteger(requiredBytes) || requiredBytes < 0)
        throw new RangeError("Invalid requiredBytes");
    if (!storage?.getDirectory) throw new Error("archive_staging_unsupported");
    if (signal?.aborted) throw abortError();
    await recoverArchiveTemps(storage, locks);
    if (signal?.aborted) throw abortError();
    // The browser's usage figure is only an estimate (it can even exceed the
    // quota), so never refuse up front: write and report a real quota error.
    const freeBytes = async () => {
        try {
            const { quota, usage } = await storage.estimate();
            return Number.isFinite(quota) && Number.isFinite(usage)
                ? Math.max(0, quota - usage)
                : null;
        } catch {
            return null;
        }
    };
    if (signal?.aborted) throw abortError();

    const root = await storage.getDirectory();
    const folderName = `archive-${crypto.randomUUID()}`;
    const release = await lockArchiveTemp(folderName, locks);
    let folder;
    try {
        folder = await root.getDirectoryHandle(folderName, { create: true });
    } catch (error) {
        await release();
        throw error;
    }
    const entries = new Map();
    const active = new Set();
    let reserved = 0;
    let disposed = false;
    let disposal;
    const controller = new AbortController();
    const check = () => {
        if (disposed || signal?.aborted) throw abortError();
    };
    const dispose = () => {
        if (disposal) return disposal;
        disposed = true;
        controller.abort();
        signal?.removeEventListener("abort", onAbort);
        disposal = (async () => {
            await Promise.allSettled([...active]);
            try {
                await root
                    .removeEntry(folderName, { recursive: true })
                    .catch((e) => {
                        if (e.name !== "NotFoundError") throw e;
                    });
                entries.clear();
            } finally {
                await release();
            }
        })().catch((error) => {
            disposal = undefined;
            throw error;
        });
        return disposal;
    };
    const onAbort = () => void dispose().catch(() => {});
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
        const error = abortError();
        try {
            await dispose();
        } catch (cleanupError) {
            error.cleanupError = cleanupError;
        }
        throw error;
    }

    const write = (
        entryId,
        readableStream,
        { expectedBytes, onProgress } = {},
    ) => {
        check();
        if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0)
            throw new RangeError("Invalid expectedBytes");
        if (entries.has(entryId))
            throw new Error("archive_staging_duplicate_entry");
        if (expectedBytes > requiredBytes - reserved)
            throw new Error("archive_staging_no_space");
        const memory = expectedBytes <= memoryLimit;
        const record = {
            name: `file-${crypto.randomUUID()}`,
            expectedBytes,
            memory,
            ready: false,
        };
        entries.set(entryId, record);
        reserved += expectedBytes;
        const task = (async () => {
            let reader;
            let writable;
            let onCancel;
            let cancellation;
            const cancel = () => {
                cancellation ??= Promise.allSettled([
                    ...(reader
                        ? [Promise.resolve().then(() => reader.cancel())]
                        : []),
                    ...(writable
                        ? [Promise.resolve().then(() => writable.abort())]
                        : []),
                ]);
                return cancellation;
            };
            try {
                if (memory) {
                    const chunks = [];
                    writable = {
                        write: async (value) => void chunks.push(value),
                        close: async () => {
                            record.file = new File(chunks, record.name);
                        },
                        abort: async () => void (chunks.length = 0),
                    };
                } else {
                    const handle = await folder.getFileHandle(record.name, {
                        create: true,
                    });
                    check();
                    writable = await handle.createWritable();
                }
                check();
                reader = readableStream.getReader();
                const cancelled = new Promise((_, reject) => {
                    onCancel = () => {
                        void cancel();
                        reject(abortError());
                    };
                    controller.signal.addEventListener("abort", onCancel, {
                        once: true,
                    });
                });
                let bytes = 0;
                let done = false;
                while (!done) {
                    const result = await Promise.race([
                        reader.read(),
                        cancelled,
                    ]);
                    check();
                    ({ done } = result);
                    if (done) break;
                    const { value } = result;
                    if (!(value instanceof Uint8Array))
                        throw new TypeError("Expected byte chunk");
                    bytes += value.byteLength;
                    if (bytes > expectedBytes)
                        throw new Error("archive_staging_size_mismatch");
                    await Promise.race([writable.write(value), cancelled]);
                    check();
                    onProgress?.(bytes);
                }
                if (bytes !== expectedBytes)
                    throw new Error("archive_staging_size_mismatch");
                await Promise.race([writable.close(), cancelled]);
                check();
                record.ready = true;
            } catch (caught) {
                let error = caught;
                const failures = (await cancel())
                    .filter((result) => result.status === "rejected")
                    .map((result) => result.reason);
                try {
                    if (!memory) await folder.removeEntry(record.name);
                } catch (e) {
                    if (e.name !== "NotFoundError") failures.push(e);
                } finally {
                    entries.delete(entryId);
                    reserved -= expectedBytes;
                }
                if (caught?.name === "QuotaExceededError") {
                    const free = await freeBytes();
                    error = Object.assign(
                        new Error("archive_staging_no_space"),
                        {
                            cause: caught,
                            neededBytes: expectedBytes,
                            freeBytes: free,
                        },
                    );
                }
                if (failures.length)
                    error.cleanupError =
                        failures.length === 1
                            ? failures[0]
                            : new globalThis.AggregateError(
                                  failures,
                                  "Archive cleanup failed",
                              );
                throw error;
            } finally {
                if (onCancel)
                    controller.signal.removeEventListener("abort", onCancel);
                reader?.releaseLock();
            }
        })();
        active.add(task);
        void task.finally(() => active.delete(task)).catch(() => {});
        return task;
    };
    const getFile = async (entryId) => {
        check();
        const record = entries.get(entryId);
        if (!record?.ready) throw new Error("archive_staging_entry_not_ready");
        const file = record.memory
            ? record.file
            : await (await folder.getFileHandle(record.name)).getFile();
        check();
        return file;
    };
    const remove = async (entryId) => {
        check();
        const record = entries.get(entryId);
        if (!record) return;
        if (!record.ready) throw new Error("archive_staging_entry_not_ready");
        const task = (async () => {
            try {
                if (!record.memory) await folder.removeEntry(record.name);
            } catch (error) {
                if (error.name !== "NotFoundError") throw error;
            }
            record.file = undefined;
            if (entries.get(entryId) === record) {
                entries.delete(entryId);
                reserved -= record.expectedBytes;
            }
        })();
        active.add(task);
        void task.finally(() => active.delete(task)).catch(() => {});
        return task;
    };
    return { write, getFile, remove, dispose };
}
