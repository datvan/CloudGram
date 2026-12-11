const archiveName =
    /^archive-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const lockName = (path) => `cloudgram:archive-temp:${path}`;
// A file written this recently may belong to a download still in progress.
const GRACE = 60 * 1000;

/**
 * Remove temporary files this app left in the browser's private storage
 * (partial downloads and extraction folders). Entries another tab still holds
 * a lock on, or that were written a moment ago, are kept.
 * Returns { removed, bytes }.
 */
export async function cleanTempStorage({
    storage = globalThis.navigator?.storage,
    locks = globalThis.navigator?.locks,
    now = Date.now(),
} = {}) {
    const total = { removed: 0, bytes: 0 };
    if (!storage?.getDirectory) return total;
    const root = await storage.getDirectory();
    const withLock = async (path, work) => {
        if (!locks?.request) return work();
        return locks.request(
            lockName(path),
            { mode: "exclusive", ifAvailable: true },
            (lock) => (lock ? work() : undefined),
        );
    };
    const sizeOf = async (handle) => {
        if (handle.kind === "file") return (await handle.getFile()).size;
        let bytes = 0;
        for await (const [, child] of handle.entries())
            bytes += await sizeOf(child);
        return bytes;
    };
    const drop = async (folder, name, handle, path, guarded) => {
        await withLock(path, async () => {
            try {
                if (guarded) {
                    const file = await handle.getFile();
                    if (now - file.lastModified < GRACE) return;
                }
                const bytes = await sizeOf(handle).catch(() => 0);
                await folder.removeEntry(name, {
                    recursive: handle.kind === "directory",
                });
                total.removed++;
                total.bytes += bytes;
            } catch {
                // in use or already gone: leave it for the next cleanup
            }
        });
    };
    for await (const [name, handle] of root.entries())
        if (archiveName.test(name) && handle.kind === "directory")
            await drop(root, name, handle, name, false);
    let downloads;
    try {
        downloads = await root.getDirectoryHandle("downloads");
    } catch (error) {
        if (error.name === "NotFoundError") return total;
        throw error;
    }
    for await (const [name, handle] of downloads.entries())
        if (handle.kind === "file")
            await drop(
                downloads,
                name,
                handle,
                `downloads/${name}`,
                !archiveName.test(name),
            );
    return total;
}
