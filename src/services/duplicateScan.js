import { hashBlob } from "./fileHash.js";

const validHash = (record) =>
    typeof record.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(record.sha256) &&
    record.hashedSize === record.size;

// Dependencies are injectable so the scanner can be checked without Telegram.
export async function scanLibraryDuplicates(options = {}) {
    const {
        onProgress,
        hash = hashBlob,
        folderId,
        recursive = false,
    } = options;
    let {
        signal,
        getSnapshot,
        getScope,
        fetchFile,
        getScopeSignal,
        update,
        flush,
    } = options;
    if (!getSnapshot || !getScope || !fetchFile || !update || !flush) {
        const [drive, uploads, downloads] = await Promise.all([
            import("./drive"),
            import("./uploadLog"),
            import("../utils/downloadFile"),
        ]);
        getSnapshot ??= drive.getSnapshot;
        getScope ??= uploads.uploadScope;
        getScopeSignal ??= uploads.uploadScopeSignal;
        fetchFile ??= downloads.fetchFile;
        update ??= drive.update;
        flush ??= drive.flush;
    }
    const scope = getScope();
    if (getScopeSignal) {
        const scopeSignal = getScopeSignal(scope);
        signal = signal ? AbortSignal.any([signal, scopeSignal]) : scopeSignal;
    }
    const original = [...getSnapshot().records];
    const byId = new Map(original.map((record) => [record.id, record]));
    let validatedRecords;
    const isCurrent = () => {
        if (!scope || getScope() !== scope) return false;
        const records = getSnapshot().records;
        if (records === validatedRecords) return true;
        const same =
            records.length === original.length &&
            records.every((record) => byId.get(record.id) === record);
        if (same) validatedRecords = records;
        return same;
    };
    const assertCurrent = () => {
        if (!isCurrent()) throw new Error("duplicate_scan_stale");
        signal?.throwIfAborted();
    };
    const visible = (record) => {
        const seen = new Set();
        let cursor = record;
        while (cursor) {
            if (cursor.deleted || cursor.trashedAt || seen.has(cursor.id))
                return false;
            seen.add(cursor.id);
            if (cursor.parent == null) return true;
            cursor = byId.get(cursor.parent);
            if (!cursor || cursor.type !== "folder") return false;
        }
        return true;
    };
    // Undefined means the whole library; null means only the root folder.
    const inScope = (record) => {
        if (folderId === undefined) return true;
        let parent = record.parent ?? null;
        if (!recursive) return parent === folderId;
        while (parent !== folderId) {
            if (parent === null) return false;
            parent = byId.get(parent)?.parent ?? null;
        }
        return true;
    };
    const files = original.filter(
        (record) =>
            record.type === "file" &&
            record.file_id != null &&
            !record.pending &&
            visible(record) &&
            inScope(record),
    );
    const sizes = new Map();
    for (const record of files) {
        if (!Number.isSafeInteger(record.size) || record.size < 0) continue;
        if (!sizes.has(record.size)) sizes.set(record.size, []);
        sizes.get(record.size).push(record);
    }
    const folderPath = (record) => {
        const names = [];
        let parent = byId.get(record.parent);
        while (parent) {
            names.push(parent.name);
            parent = byId.get(parent.parent);
        }
        return names.length ? `/${names.reverse().join("/")}` : "/";
    };
    const matches = new Map();
    const errors = [];
    let scanned = 0;
    let skippedUnique = 0;
    let status = "complete";
    let lastProgress = -Infinity;
    let lastYield = performance.now();
    let batchCount = 0;
    const progress = (current = null, force = false) => {
        const now = performance.now();
        if (!force && now - lastProgress < 250) return;
        lastProgress = now;
        onProgress?.({ scanned, total: files.length, current });
    };
    try {
        assertCurrent();
        progress();
        for (const record of files) {
            if (++batchCount >= 128 || performance.now() - lastYield >= 16) {
                await new Promise((resolve) => setTimeout(resolve, 0));
                lastYield = performance.now();
                batchCount = 0;
            }
            assertCurrent();
            progress(record);
            if (!sizes.has(record.size)) {
                errors.push({
                    record,
                    error: new Error("duplicate_scan_invalid_size"),
                });
                progress();
                continue;
            }
            if (sizes.get(record.size).length === 1) {
                scanned++;
                skippedUnique++;
                progress();
                continue;
            }
            let sha256 = record.sha256;
            let cleanupError;
            try {
                if (!validHash(record)) {
                    let source;
                    let failure;
                    try {
                        source = await fetchFile(record.id, record.file_id, {
                            quiet: true,
                            owned: true,
                            signal,
                            assertCurrent,
                        });
                        assertCurrent();
                        if (source.blob.size !== record.size)
                            throw new Error("duplicate_scan_size_changed");
                        sha256 = await hash(source.blob, { signal });
                        assertCurrent();
                        if (!/^[0-9a-f]{64}$/.test(sha256))
                            throw new Error("duplicate_scan_invalid_hash");
                    } catch (error) {
                        failure = error;
                    } finally {
                        if (source) {
                            try {
                                await source.dispose();
                            } catch (error) {
                                cleanupError = error;
                                if (failure) failure.cleanupError = error;
                                else failure = error;
                            }
                        }
                    }
                    if (failure) throw failure;
                    assertCurrent();
                    // Accept only our synchronous metadata write into the baseline.
                    // All unrelated tree mutations must still invalidate the scan.
                    const saved = update(
                        record.id,
                        { sha256, hashedSize: record.size },
                        { preserveModifiedAt: true },
                    );
                    if (!saved)
                        throw new Error("duplicate_scan_hash_not_saved");
                    byId.set(record.id, saved);
                    validatedRecords = undefined;
                }
                assertCurrent();
                const key = `${record.size}:${sha256}`;
                if (!matches.has(key)) matches.set(key, []);
                matches.get(key).push({ record, path: folderPath(record) });
                scanned++;
            } catch (error) {
                if ((!isCurrent() || signal?.aborted) && cleanupError)
                    errors.push({ record, error });
                assertCurrent();
                errors.push({ record, error });
            }
            progress();
        }
        assertCurrent();
    } catch (error) {
        status = !isCurrent()
            ? "stale"
            : signal?.aborted || error.name === "AbortError"
            ? "cancelled"
            : "error";
        if (status === "error") errors.push({ record: null, error });
    }
    // Keep completed work even when the user stops the scan. Do not flush a
    // different account, and surface persistence failures instead of claiming success.
    if (isCurrent()) {
        try {
            await flush();
            if (!isCurrent()) status = "stale";
        } catch (error) {
            status = isCurrent() ? "error" : "stale";
            errors.push({ record: null, error });
        }
    }
    progress(null, true);
    const groups = isCurrent()
        ? [...matches.values()]
              .filter((items) => items.length > 1)
              .map((items) => ({ size: items[0].record.size, items }))
        : [];
    return {
        status,
        groups,
        errors,
        scanned,
        skippedUnique,
        total: files.length,
        unscanned: files.length - scanned,
        isCurrent,
    };
}
