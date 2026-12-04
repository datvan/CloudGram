import { getRecord } from "../drive";
import { uploadScope } from "../uploadLog";
import { fetchFile } from "../../utils/downloadFile";
import { recoverArchiveTemps } from "./archiveTemp.js";

export async function fetchArchiveSource(
    record,
    { signal, assertCurrent } = {},
) {
    if (typeof assertCurrent !== "function")
        throw new TypeError("assertCurrent is required");
    const scope = uploadScope();
    const check = () => {
        signal?.throwIfAborted();
        assertCurrent();
        if (
            !scope ||
            uploadScope() !== scope ||
            getRecord(record?.id) !== record
        )
            throw new Error("archive_source_stale");
        if (record.type !== "file" || record.file_id == null)
            throw new Error("archive_source_invalid");
        const seen = new Set();
        let item = record;
        while (item) {
            if (item.trashedAt || seen.has(item.id))
                throw new Error("archive_source_invalid");
            seen.add(item.id);
            if (!item.parent) break;
            item = getRecord(item.parent);
            if (!item || item.type !== "folder")
                throw new Error("archive_source_invalid");
        }
    };
    check();
    await recoverArchiveTemps();
    check();
    const result = await fetchFile(record.id, record.file_id, {
        quiet: true,
        owned: true,
        signal,
        assertCurrent: check,
    });
    let disposal;
    const dispose = () => {
        signal?.removeEventListener("abort", onAbort);
        disposal ??= Promise.resolve()
            .then(() => result.dispose())
            .catch((error) => {
                disposal = undefined;
                throw error;
            });
        return disposal;
    };
    const onAbort = () => void dispose().catch(() => {});
    try {
        signal?.addEventListener("abort", onAbort, { once: true });
        check();
        return { blob: result.blob, dispose };
    } catch (error) {
        try {
            await dispose();
        } catch (cleanupError) {
            error.cleanupError = cleanupError;
        }
        throw error;
    }
}
