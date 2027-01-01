import { PART } from "./documentStore.js";

const tempName =
    /^.+-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const lockName = (dirName, name) => `cloudgram:parity-temp:${dirName}/${name}`;

export function createOpfsSink({
    root = () => navigator.storage.getDirectory(),
    dirName = "parity-temp",
    locks = globalThis.navigator?.locks,
} = {}) {
    const directory = async () =>
        (await root()).getDirectoryHandle(dirName, { create: true });
    return {
        async open(name) {
            if (!locks?.request) throw new Error("Web Locks unavailable");
            const fileName = `${encodeURIComponent(name) || "temp"}-${crypto.randomUUID()}`;
            let release;
            const held = new Promise((resolve) => (release = resolve));
            let acquired;
            const ready = new Promise((resolve) => (acquired = resolve));
            const request = locks.request(
                lockName(dirName, fileName),
                { mode: "exclusive" },
                () => {
                    acquired();
                    return held;
                },
            );
            await Promise.race([ready, request]);
            let folder;
            let writable;
            try {
                folder = await directory();
                const handle = await folder.getFileHandle(fileName, {
                    create: true,
                });
                writable = await handle.createWritable();
            } catch (error) {
                if (folder) await folder.removeEntry(fileName).catch(() => {});
                release();
                await request;
                throw error;
            }
            let size = 0;
            let finalized = false;
            let discarded = false;
            let disposal;
            return {
                get size() {
                    return size;
                },
                async append(bytes) {
                    if (discarded || finalized) throw new Error("Sink closed");
                    try {
                        await writable.write({
                            type: "write",
                            position: size,
                            data: bytes,
                        });
                    } catch (error) {
                        if (error?.name === "QuotaExceededError")
                            throw Object.assign(
                                new Error("NO_SPACE", { cause: error }),
                                { code: "NO_SPACE" },
                            );
                        throw error;
                    }
                    size += bytes.byteLength;
                },
                async finalize() {
                    if (discarded || finalized) throw new Error("Sink closed");
                    finalized = true;
                    try {
                        await writable.close();
                    } catch (error) {
                        if (error?.name === "QuotaExceededError")
                            throw Object.assign(
                                new Error("NO_SPACE", { cause: error }),
                                { code: "NO_SPACE" },
                            );
                        throw error;
                    }
                    writable = null;
                    const file = await (
                        await folder.getFileHandle(fileName)
                    ).getFile();
                    return {
                        size,
                        file,
                        async readPart(index) {
                            return new Uint8Array(
                                await file
                                    .slice(
                                        index * PART,
                                        Math.min(size, (index + 1) * PART),
                                    )
                                    .arrayBuffer(),
                            );
                        },
                    };
                },
                async discard() {
                    if (disposal) return disposal;
                    discarded = true;
                    disposal = (async () => {
                        try {
                            let closeError;
                            try {
                                if (writable) await writable.close();
                            } catch (error) {
                                closeError = error;
                            }
                            try {
                                await folder.removeEntry(fileName);
                            } catch (error) {
                                if (error.name !== "NotFoundError") throw error;
                            }
                            if (closeError) throw closeError;
                        } finally {
                            release();
                            await request;
                        }
                    })();
                    return disposal;
                },
            };
        },
        async list() {
            const folder = await directory();
            const names = [];
            for await (const [name, handle] of folder.entries())
                if (handle.kind === "file" && tempName.test(name))
                    names.push(name);
            return names;
        },
        async cleanupStale() {
            if (!locks?.request) return 0;
            const folder = await directory();
            let removed = 0;
            for await (const [name, handle] of folder.entries()) {
                if (handle.kind !== "file" || !tempName.test(name)) continue;
                await locks.request(
                    lockName(dirName, name),
                    { mode: "exclusive", ifAvailable: true },
                    async (lock) => {
                        if (!lock) return;
                        try {
                            await folder.removeEntry(name);
                            removed++;
                        } catch (error) {
                            if (error.name !== "NotFoundError") throw error;
                        }
                    },
                );
            }
            return removed;
        },
        async estimateFreeBytes() {
            try {
                const { quota, usage } =
                    await globalThis.navigator.storage.estimate();
                return Number.isFinite(quota) && Number.isFinite(usage)
                    ? Math.max(0, quota - usage)
                    : 0;
            } catch {
                return 0;
            }
        },
    };
}
