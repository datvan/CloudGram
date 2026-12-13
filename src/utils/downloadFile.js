import { Api } from "telegram";

import { getRecord } from "../services/drive";
import { getClient } from "../services/telegram";
import {
    completedProgress,
    downloadProgress,
    errorProgress,
} from "../redux/actions/progressAction";
import { Store } from "../redux/store";
import { messagesOf } from "./splitPlan";
import {
    downloadIntegrity,
    downloadParts,
    encryptedRange,
    filePart,
} from "./transfer";
import { lockArchiveTemp } from "../services/archive/archiveTemp.js";
import { CHUNK } from "../services/fileCrypto";

/** The full-size copy of a photo: its location type and byte size. */
function largestPhotoSize(photo) {
    let best = null;
    for (const s of photo?.sizes ?? []) {
        const bytes =
            s.className === "PhotoSizeProgressive"
                ? Math.max(...s.sizes)
                : s.className === "PhotoSize"
                ? s.size
                : 0;
        if (bytes && (!best || bytes > best.bytes)) {
            best = { type: s.type, bytes };
        }
    }
    return best;
}

/** Where a message's file lives on Telegram, or null for anything else. */
export function locate(media) {
    const doc = media.document;
    if (doc) {
        return {
            location: new Api.InputDocumentFileLocation({
                id: doc.id,
                accessHash: doc.accessHash,
                fileReference: doc.fileReference,
                thumbSize: "",
            }),
            dcId: doc.dcId,
            size: Number(doc.size?.value ?? doc.size),
            mimeType: doc.mimeType,
        };
    }
    // a file sent as a photo has no document, only scaled copies
    const photo = media.photo;
    const full = largestPhotoSize(photo);
    if (photo && full) {
        return {
            location: new Api.InputPhotoFileLocation({
                id: photo.id,
                accessHash: photo.accessHash,
                fileReference: photo.fileReference,
                thumbSize: full.type,
            }),
            dcId: photo.dcId,
            size: full.bytes,
            mimeType: "image/jpeg",
        };
    }
    return null;
}

// Above this a download is written to the browser's private disk area (the
// origin private file system) as it arrives, the way Telegram Web does, rather
// than held whole in memory, which a tab of a few GB cannot do.
const TO_DISK = 64 * 1024 * 1024;
// what an earlier visit left there is cleared a day later, when it is surely
// saved and no longer being written
const STALE = 24 * 60 * 60 * 1000;

async function downloadsFolder() {
    const root = await navigator.storage?.getDirectory?.();
    return root?.getDirectoryHandle("downloads", { create: true });
}

async function clearStale(folder) {
    const now = Date.now();
    for await (const [name, handle] of folder.entries()) {
        if (name.startsWith("archive-")) continue;
        try {
            const file = await handle.getFile();
            if (now - file.lastModified > STALE) await folder.removeEntry(name);
        } catch {
            // still being written by another download, or already gone
        }
    }
}

/**
 * A file on disk for the download to land in, or null where the browser
 * has no such place (it is then held in memory as before).
 */
async function diskTarget(id, size, owned = false, check) {
    let folder;
    const name = owned
        ? `archive-${crypto.randomUUID()}`
        : `${id}-${Date.now()}`;
    let release;
    const remove = async () => {
        try {
            await folder?.removeEntry(name);
        } catch (error) {
            if (owned && error.name !== "NotFoundError") throw error;
        } finally {
            await release?.();
        }
    };
    let writable;
    let released = false;
    try {
        folder = await downloadsFolder();
        if (!folder) return null;
        if (owned) check();
        if (!owned) clearStale(folder).catch(() => {});
        if (owned) {
            release = await lockArchiveTemp(`downloads/${name}`);
            check();
        }
        const handle = await folder.getFileHandle(name, { create: true });
        if (owned) check();
        writable = await handle.createWritable();
        if (owned) check();
        // claims the whole size now, so a full disk shows before any download
        await writable.truncate(size);
        return {
            write: (bytes, position) =>
                writable.write({ type: "write", position, data: bytes }),
            async finish() {
                await writable.close();
                released = true;
                return handle.getFile();
            },
            dispose: remove,
            async abort() {
                if (!released) {
                    if (owned) await writable.abort();
                    else await writable.abort().catch(() => {});
                    released = true;
                }
                await remove();
            },
        };
    } catch (error) {
        try {
            if (writable && !released) {
                if (owned) await writable.abort();
                else await writable.abort().catch(() => {});
            }
            await remove();
        } catch (cleanupError) {
            error.cleanupError = cleanupError;
            throw error;
        }
        if (owned || error?.name === "QuotaExceededError") throw error;
        return null;
    }
}

async function cleanupOnError(disk, error) {
    try {
        await disk?.abort();
    } catch (cleanupError) {
        error.cleanupError = cleanupError;
    }
}

async function ownedPlain(client, file, check, write, report, integrity) {
    const partSize = 512 * 1024;
    const chunks = [];
    for (let offset = 0; offset < file.size; offset += partSize) {
        check();
        const bytes = await filePart(client, file, offset / partSize, partSize);
        check();
        if (bytes.length !== Math.min(partSize, file.size - offset))
            throw new Error("archive_source_short_read");
        if (integrity) {
            await integrity.add(bytes, offset);
            check();
        }
        if (write) await write(bytes, offset);
        else chunks.push(bytes);
        check();
        report(offset + bytes.length);
    }
    return new Blob(chunks);
}

/**
 * Pull a file's bytes out of Saved Messages, reporting progress under `id`
 * unless `quiet` (the viewer fetching the next picture ahead of time).
 *
 * A large file goes to disk as it arrives and comes back as a disk-backed
 * Blob; a small one, or one where the browser has no disk area, is held in
 * memory.
 */
export async function fetchFile(
    id,
    file_id,
    {
        quiet = false,
        client = getClient(),
        onProgress,
        signal,
        owned = false,
        assertCurrent,
    } = {},
) {
    const check = () => {
        signal?.throwIfAborted();
        assertCurrent?.();
    };
    const dispatch = (action) => {
        check();
        if (action.type === "DOWNLOADING") onProgress?.(action.percentage);
        if (!quiet) Store.dispatch(action);
    };
    dispatch(downloadProgress(id, 0));
    try {
        // a cut file is several messages; `file_id` may also be another
        // message of the record (its storyboard), which is just one
        const record = getRecord(id);
        const ids =
            record?.file_id === file_id ||
            (record?.parts?.length > 1 && record.parity?.retired?.includes(file_id))
                ? messagesOf(record) : [file_id];
        if (ids.length > 1) {
            const blob = await fetchSlices(
                id,
                ids,
                record.mime,
                dispatch,
                record.parts,
                client,
                owned,
                check,
            );
            try {
                dispatch(completedProgress(id));
                return blob;
            } catch (error) {
                if (owned) {
                    try {
                        await blob.dispose();
                    } catch (cleanupError) {
                        error.cleanupError = cleanupError;
                    }
                }
                throw error;
            }
        }
        const message = await client.getMessages("me", { ids: file_id });
        signal?.throwIfAborted();
        assertCurrent?.();
        const media = message[0]?.media;

        if (!media) {
            // the record points at a message that is no longer there
            throw new Error("File missing on Telegram");
        }

        const file = locate(media);
        if (record?.file_id === file_id && record.enc) {
            if (!file) throw new Error("Unknown media");
            const size = record.enc.size;
            if (owned && (!Number.isSafeInteger(size) || size < 0))
                throw new Error("archive_source_invalid_size");
            const disk =
                size > TO_DISK
                    ? await diskTarget(id, size, owned, check)
                    : null;
            if (owned && size > TO_DISK && !disk)
                throw new Error("archive_source_opfs_required");
            const chunks = [];
            try {
                signal?.throwIfAborted();
                assertCurrent?.();
                if (!size)
                    await encryptedRange(client, file, record.enc, 0, -1);
                for (let start = 0; start < size; start += CHUNK) {
                    const bytes = await encryptedRange(
                        client,
                        file,
                        record.enc,
                        start,
                        Math.min(size - 1, start + CHUNK - 1),
                    );
                    check();
                    if (disk) await disk.write(bytes, start);
                    else chunks.push(bytes);
                    dispatch(
                        downloadProgress(
                            id,
                            ((start + bytes.length) / size) * 100,
                        ),
                    );
                }
                if (owned) check();
                const blob = new Blob(
                    [disk ? await disk.finish() : new Blob(chunks)],
                    { type: record.mime || "application/octet-stream" },
                );
                dispatch(completedProgress(id));
                return owned
                    ? { blob, dispose: disk?.dispose ?? (async () => {}) }
                    : blob;
            } catch (error) {
                await cleanupOnError(disk, error);
                throw error;
            }
        }
        if (
            owned &&
            file &&
            (!Number.isSafeInteger(file.size) || file.size < 0)
        )
            throw new Error("archive_source_invalid_size");
        const fileSize = Math.max(1, file?.size ?? 1);
        const report = (downloaded) =>
            dispatch(downloadProgress(id, (downloaded / fileSize) * 100));

        const type = file?.mimeType ?? "image/jpeg";
        const disk =
            file && file.size > TO_DISK
                ? await diskTarget(id, file.size, owned, check)
                : null;
        if (owned && file?.size > TO_DISK && !disk)
            throw new Error("archive_source_opfs_required");
        let data;
        try {
            signal?.throwIfAborted();
            assertCurrent?.();
            if (!file) throw new Error("Unknown media");
            if (owned) {
                data = await ownedPlain(
                    client,
                    file,
                    check,
                    disk?.write,
                    report,
                );
                if (disk) data = await disk.finish();
            } else if (disk) {
                await downloadParts(client, file, {
                    onProgress: report,
                    write: disk.write,
                });
                data = await disk.finish();
            } else {
                data = await downloadParts(client, file, {
                    onProgress: report,
                });
            }
        } catch (error) {
            if (disk || signal?.aborted || owned) {
                // GramJS's own download would hold it all in memory, which a
                // file this large is written to disk to avoid
                await cleanupOnError(disk, error);
                throw error;
            }
            console.log("Parallel download failed, retrying slowly", error);
            data = await client.downloadMedia(media, {
                progressCallback: (downloaded) =>
                    report(Number(downloaded.value ?? downloaded)),
            });
        }
        try {
            dispatch(completedProgress(id));
            const blob = new Blob([data], { type });
            return owned
                ? { blob, dispose: disk?.dispose ?? (async () => {}) }
                : blob;
        } catch (error) {
            await cleanupOnError(disk, error);
            throw error;
        }
    } catch (e) {
        // without this the spinner would sit at its last percentage forever
        if (owned) throw e;
        console.log(e);
        dispatch(errorProgress(id, e?.message ?? "Download failed"));
        throw e;
    }
}

/**
 * A file sent as several messages (uploadFile.js), written one after the
 * other into one file on disk. Needs the disk area: a file this big does not
 * fit in memory.
 */
async function fetchSlices(
    id,
    ids,
    mime,
    dispatch,
    records,
    client,
    owned,
    check,
) {
    const messages = await client.getMessages("me", { ids });
    if (owned) check();
    const files = messages.map((m) => m?.media && locate(m.media));
    if (files.length !== ids.length || files.some((f) => !f))
        throw new Error("File missing on Telegram");
    const total = files.reduce(
        (sum, f, i) => sum + (records[i].enc?.size ?? f.size),
        0,
    );
    if (owned) {
        let sum = 0;
        for (const [i, file] of files.entries()) {
            const size = records[i].enc?.size ?? file.size;
            if (
                !Number.isSafeInteger(size) ||
                size < 0 ||
                !Number.isSafeInteger(sum + size)
            )
                throw new Error("archive_source_invalid_size");
            sum += size;
        }
    }
    const disk = await diskTarget(id, total, owned, check);
    if (!disk)
        throw new Error(
            "TrÃƒÆ’Ã‚Â¬nh duyÃƒÂ¡Ã‚Â»Ã¢â‚¬Â¡t nÃƒÆ’Ã‚Â y khÃƒÆ’Ã‚Â´ng tÃƒÂ¡Ã‚ÂºÃ‚Â£i Ãƒâ€žÃ¢â‚¬ËœÃƒâ€ Ã‚Â°ÃƒÂ¡Ã‚Â»Ã‚Â£c tÃƒÂ¡Ã‚Â»Ã¢â‚¬Â¡p lÃƒÂ¡Ã‚Â»Ã¢â‚¬Âºn nhÃƒâ€ Ã‚Â° vÃƒÂ¡Ã‚ÂºÃ‚Â­y",
        );
    try {
        if (owned) dispatch(downloadProgress(id, 0));
        let base = 0;
        for (const [i, file] of files.entries()) {
            const start = base;
            const integrity = downloadIntegrity(
                records[i],
                file.size,
                i + 1,
                files.length,
            );
            if (records[i].enc) {
                const enc = records[i].enc;
                if (!enc.size)
                    await encryptedRange(client, file, enc, 0, -1, integrity);
                for (let at = 0; at < enc.size; at += CHUNK) {
                    const bytes = await encryptedRange(
                        client,
                        file,
                        enc,
                        at,
                        Math.min(enc.size - 1, at + CHUNK - 1),
                        integrity,
                    );
                    if (owned) check();
                    await disk.write(bytes, start + at);
                    dispatch(
                        downloadProgress(
                            id,
                            ((start + at + bytes.length) / total) * 100,
                        ),
                    );
                }
                if (integrity) {
                    if (owned) check();
                    await integrity.finish();
                    if (owned) check();
                }
                base += enc.size;
                continue;
            }
            if (owned) {
                await ownedPlain(
                    client,
                    file,
                    check,
                    (bytes, position) => disk.write(bytes, start + position),
                    (done) =>
                        dispatch(
                            downloadProgress(
                                id,
                                ((start + done) / total) * 100,
                            ),
                        ),
                    integrity,
                );
                if (integrity) {
                    check();
                    await integrity.finish();
                    check();
                }
                base += file.size;
                continue;
            }
            await downloadParts(client, file, {
                onProgress: (done) =>
                    dispatch(
                        downloadProgress(id, ((start + done) / total) * 100),
                    ),
                write: (bytes, position) => disk.write(bytes, start + position),
                integrity,
            });
            if (integrity) await integrity.finish();
            base += file.size;
        }
        if (owned) check();
        const blob = new Blob([await disk.finish()], {
            type: mime || files[0].mimeType,
        });
        return owned ? { blob, dispose: disk.dispose } : blob;
    } catch (error) {
        await cleanupOnError(disk, error);
        throw error;
    }
}

export function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = name ?? "download";
    link.click();
    link.remove();
    // revoking straight away can cancel the download in some browsers
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export default async function downloadFile(id, file_id, name) {
    try {
        saveBlob(await fetchFile(id, file_id), name);
    } catch {
        // already reported through the progress entry
    }
}
