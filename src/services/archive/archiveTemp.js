const archiveName =
    /^archive-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const lockName = (path) => `cloudgram:archive-temp:${path}`;

// Keep ownership after closing the writer: readers and queued uploads still use it.
export async function lockArchiveTemp(
    path,
    locks = globalThis.navigator?.locks,
) {
    if (!locks?.request) return async () => {};
    let release;
    const held = new Promise((resolve) => (release = resolve));
    let acquired;
    const ready = new Promise((resolve) => (acquired = resolve));
    const request = locks.request(lockName(path), { mode: "exclusive" }, () => {
        acquired();
        return held;
    });
    await Promise.race([ready, request]);
    return async () => {
        release();
        await request;
    };
}

export async function recoverArchiveTemps(
    storage = globalThis.navigator?.storage,
    locks = globalThis.navigator?.locks,
) {
    // Never infer inactivity from age, or delete without cross-tab ownership.
    if (!storage?.getDirectory || !locks?.request) return;
    const root = await storage.getDirectory();
    const recover = async (folder, prefix, kind) => {
        for await (const [name, handle] of folder.entries()) {
            if (!archiveName.test(name) || handle.kind !== kind) continue;
            await locks.request(
                lockName(`${prefix}${name}`),
                { mode: "exclusive", ifAvailable: true },
                async (lock) => {
                    if (!lock) return;
                    try {
                        await folder.removeEntry(name, {
                            recursive: kind === "directory",
                        });
                    } catch {
                        // Leave failed removals for the next archive attempt.
                    }
                },
            );
        }
    };
    await recover(root, "", "directory");
    let downloads;
    try {
        downloads = await root.getDirectoryHandle("downloads");
    } catch (error) {
        if (error.name === "NotFoundError") return;
        throw error;
    }
    await recover(downloads, "downloads/", "file");
}
