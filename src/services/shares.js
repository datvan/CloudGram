/**
 * Share links, owner side (the server half is server/shares.js).
 *
 * Two modes:
 *   - "proxy" (shared Telegram accounts): zero-copy, instant link. Only the
 *     owner's Telegram message pointers are registered on the server; file
 *     name, MIME, size and per-file encryption keys stay sealed inside `meta`
 *     under the random key in the link's #fragment.
 *   - "copy" (private Telegram accounts or fallback): streams plaintext from
 *     Telegram directly into 2 MiB encrypted chunks and uploads them to the
 *     VPS (via VITE_PLAY_DIRECT_URL when configured, bypassing Cloudflare).
 */
import { api, ApiError, putShareChunk } from "./api";
import { getClient } from "./telegram";
import { flush, getRecord, update } from "./drive";
import { encryptedSize } from "./fileCrypto";
import { encryptChunk, encryptMeta, newShareKey } from "./shareCrypto";
import { checkUploadScope, uploadScope } from "./uploadLog";
import { PLAY_DIRECT } from "../config/features";
import { UPLOAD_OWNER } from "../config/security";
import { locate } from "../utils/downloadFile";
import { messagesOf } from "../utils/splitPlan";
import { downloadEncrypted, downloadParts } from "../utils/transfer";

const PARALLEL = 3;

export const shareLink = (share) =>
    `${window.location.origin}/s/${share.id}#${share.secret}`;

export const isExpired = (share) =>
    Boolean(share?.expiresAt && share.expiresAt <= Date.now());

/** True when the active session uses the VPS shared-Telegram proxy. */
export const isProxyShareAvailable = () => {
    try {
        return Boolean(getClient()?.proxyUpload);
    } catch {
        return false;
    }
};

async function inspectSources(client, record) {
    const ids =
        record?.parts?.length > 1 ? messagesOf(record) : [record.file_id];
    const messages = await client.getMessages("me", { ids });
    const files = messages.map((m) => m?.media && locate(m.media));
    if (files.length !== ids.length || files.some((f) => !f))
        throw new Error("File missing on Telegram");
    const slices = files.map((file, i) => {
        const enc =
            record?.parts?.length > 1
                ? record.parts[i]?.enc ?? null
                : record.enc ?? null;
        if (enc && file.size !== encryptedSize(enc.size))
            throw new Error("Encrypted file size mismatch");
        const plainSize = enc ? enc.size : file.size;
        return {
            id: ids[i],
            file,
            enc,
            plainSize,
            cipherSize: file.size,
        };
    });
    const totalPlain = slices.reduce((sum, s) => sum + s.plainSize, 0);
    const mime =
        record.mime ||
        (files[0].mimeType && files[0].mimeType !== "application/octet-stream"
            ? files[0].mimeType
            : "application/octet-stream");
    return { slices, totalPlain, mime };
}

async function persistShare(recordId, fileId, scope, share) {
    checkUploadScope(scope);
    const current = getRecord(recordId);
    if (!current) throw new Error("Tệp đã bị xoá trong lúc tạo link.");
    if (current.file_id !== fileId)
        throw new Error("Tệp đã thay đổi trong lúc tạo link, hãy tạo lại.");

    // the old link, if any, is replaced; its copy is not needed any more
    const previous = current.share;
    update(recordId, { share }, { immediate: true });
    // the old link goes only once the vault holds the new one, or a
    // reload could bring back a pointer to a deleted share
    const saved = await flush().then(
        () => true,
        () => false,
    );
    if (previous && saved) {
        checkUploadScope(scope);
        await removeOnServer(previous.id);
    }
    return share;
}

/**
 * Stream plaintext slices from Telegram into fixed-size encrypted chunks and
 * upload up to `PARALLEL` chunks at once, keeping memory bounded even for large
 * files and supporting out-of-order writes from parallel plain downloads.
 */
function createChunkPipe({ totalSize, chunkSize, chunks, upload, onUploaded }) {
    const pending = new Map();
    const active = new Set();
    let failed = null;
    let uploadedChunks = 0;

    const expectedLen = (index) =>
        Math.min(chunkSize, Math.max(0, totalSize - index * chunkSize));

    async function waitSlot() {
        if (failed) throw failed;
        while (active.size >= PARALLEL) {
            await Promise.race(active);
            if (failed) throw failed;
        }
    }

    function launch(index, plain) {
        const job = Promise.resolve()
            .then(() => upload(index, plain))
            .then(() => {
                uploadedChunks += 1;
                onUploaded(uploadedChunks / chunks);
            })
            .catch((error) => {
                if (!failed) failed = error;
            })
            .finally(() => active.delete(job));
        active.add(job);
    }

    return {
        async write(bytes, offset) {
            if (failed) throw failed;
            let pos = 0;
            while (pos < bytes.length) {
                const abs = offset + pos;
                const index = Math.floor(abs / chunkSize);
                const inChunk = abs - index * chunkSize;
                const need = expectedLen(index);
                const take = Math.min(bytes.length - pos, need - inChunk);
                let entry = pending.get(index);
                if (!entry) {
                    entry = {
                        buf: new Uint8Array(need),
                        filled: 0,
                        need,
                    };
                    pending.set(index, entry);
                }
                entry.buf.set(bytes.subarray(pos, pos + take), inChunk);
                entry.filled += take;
                pos += take;
                if (entry.filled === entry.need) {
                    pending.delete(index);
                    await waitSlot();
                    launch(index, entry.buf);
                }
            }
        },
        async finish() {
            if (totalSize === 0 && uploadedChunks === 0 && !failed) {
                await waitSlot();
                launch(0, new Uint8Array(0));
            }
            while (active.size) await Promise.all([...active]);
            if (failed) throw failed;
            if (pending.size || uploadedChunks !== chunks)
                throw new Error("Tệp chia sẻ chưa tải đủ dữ liệu.");
        },
    };
}

/**
 * Make a public link for a file. `days` is null for a link that lasts until
 * it is removed. `onProgress(stage, fraction)` reports "proxy" (instant
 * zero-copy) or "upload" (pipelined download + encrypt + upload, 0..1).
 */
export async function createShare(record, days, onProgress = () => {}) {
    const scope = uploadScope();
    const fileId = record.file_id;
    checkUploadScope(scope);
    const client = getClient();
    const useProxy =
        Boolean(client?.proxyUpload) &&
        Number.isSafeInteger(fileId) &&
        fileId > 0;
    onProgress(useProxy ? "proxy" : "download", 0);

    const { slices, totalPlain, mime } = await inspectSources(client, record);
    checkUploadScope(scope);
    const { key, secret } = await newShareKey();

    if (useProxy) {
        const proxyMeta = await encryptMeta(key, {
            name: record.name,
            mime,
            size: totalPlain,
            parts: slices.map((s) => ({
                size: s.plainSize,
                cipherSize: s.cipherSize,
                ...(s.enc ? { enc: s.enc } : {}),
            })),
        });
        checkUploadScope(scope);
        let view = null;
        try {
            view = await api.createShare({
                mode: "proxy",
                bytes: totalPlain,
                days,
                meta: proxyMeta,
                sources: slices.map((s) => ({ id: s.id, size: s.cipherSize })),
            });
        } catch (error) {
            if (
                !(
                    error instanceof ApiError &&
                    error.code === "proxy_unavailable"
                )
            )
                throw error;
        }
        if (view) {
            try {
                return await persistShare(record.id, fileId, scope, {
                    id: view.id,
                    secret,
                    mode: "proxy",
                    createdAt: view.createdAt,
                    expiresAt: view.expiresAt,
                });
            } catch (error) {
                if (!UPLOAD_OWNER || (scope && scope === uploadScope()))
                    await removeOnServer(view.id);
                throw error;
            }
        }
    }

    // Copy mode fallback: reserve first (fails fast on quota/disk), then
    // pipeline Telegram read -> AES-GCM encrypt -> direct VPS chunk upload.
    const meta = await encryptMeta(key, {
        name: record.name,
        mime,
        size: totalPlain,
    });
    checkUploadScope(scope);
    const { id, chunkSize, chunks, uploadKey } = await api.createShare({
        mode: "copy",
        bytes: totalPlain,
        days,
        meta,
    });
    let direct =
        PLAY_DIRECT && uploadKey
            ? {
                  url: PLAY_DIRECT,
                  key: uploadKey,
                  failed() {
                      direct = null;
                  },
              }
            : null;

    try {
        let downloaded = 0;
        let uploadFrac = 0;
        const report = () => {
            const downFrac = totalPlain
                ? Math.min(1, downloaded / totalPlain)
                : 1;
            onProgress("upload", downFrac * 0.4 + uploadFrac * 0.6);
        };
        onProgress("upload", 0);
        const pipe = createChunkPipe({
            totalSize: totalPlain,
            chunkSize,
            chunks,
            async upload(index, plain) {
                const encrypted = await encryptChunk(key, index, plain);
                checkUploadScope(scope);
                await putShareChunk(id, index, encrypted, direct);
            },
            onUploaded(frac) {
                uploadFrac = frac;
                report();
            },
        });

        let base = 0;
        for (const slice of slices) {
            const start = base;
            checkUploadScope(scope);
            if (slice.enc) {
                await downloadEncrypted(client, slice.file, slice.enc, {
                    check: () => checkUploadScope(scope),
                    write: (bytes, offset) => pipe.write(bytes, start + offset),
                    onProgress: (loaded) => {
                        downloaded = start + loaded;
                        report();
                    },
                });
            } else if (slice.plainSize > 0) {
                await downloadParts(client, slice.file, {
                    write: (bytes, offset) => pipe.write(bytes, start + offset),
                    onProgress: (loaded) => {
                        downloaded = start + loaded;
                        report();
                    },
                });
            }
            base += slice.plainSize;
        }
        await pipe.finish();
        checkUploadScope(scope);
        const view = await api.completeShare(id);
        return await persistShare(record.id, fileId, scope, {
            id,
            secret,
            mode: "copy",
            createdAt: view.createdAt,
            expiresAt: view.expiresAt,
        });
    } catch (error) {
        if (!UPLOAD_OWNER || (scope && scope === uploadScope()))
            await removeOnServer(id);
        throw error;
    }
}

async function removeOnServer(id) {
    try {
        await api.deleteShare(id);
    } catch (error) {
        // already gone (expired and swept) is what we wanted anyway
        if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
}

export async function revokeShare(record) {
    const scope = uploadScope();
    if (record.share) await removeOnServer(record.share.id);
    checkUploadScope(scope);
    update(record.id, { share: undefined }, { immediate: true });
    await flush().catch(() => {});
}

/** Best effort, for records about to be deleted for good. */
export async function dropShares(records) {
    await Promise.all(
        records
            .filter((r) => r.share)
            .map((r) => removeOnServer(r.share.id).catch(() => {})),
    );
}
