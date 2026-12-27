/**
 * Reading and streaming public share links in the browser.
 *
 * Supports both share formats:
 *   - "copy":  encrypted 2 MiB (or legacy 8 MiB) chunks stored on the VPS,
 *              sealed with shareCrypto.encryptChunk(key, index, bytes).
 *   - "proxy": zero-copy slices served directly from shared Telegram via
 *              GET /api/s/:id/slice/:slice?offset=&limit=, each slice either
 *              plain or sealed with per-file AES-256-GCM (fileCrypto.js) whose
 *              keys live only inside the encrypted share meta.
 *
 * The reader answers HTTP Range requests forwarded by public/sw.js under
 * /share-stream/<id>/<name>, returning up to 2 MiB per reply so <video> starts
 * and seeks immediately without downloading the whole file.
 */
import {
    CHUNK as FILE_CHUNK,
    ENC_CHUNK as FILE_ENC_CHUNK,
    chunkCount,
    decryptChunk as decryptFileChunk,
    encryptedSize,
    importFileKey,
    plainRangeToCipher,
} from "./fileCrypto.js";
import { decryptChunk as decryptShareChunk } from "./shareCrypto.js";

const MB = 1024 * 1024;
const LEGACY_SHARE_CHUNK = 8 * MB;
const ANSWER_BYTES = 2 * MB;
const CACHE_LIMIT = 32 * MB;
const DOWNLOAD_PARALLEL = 4;

const VIDEO_EXT = /\.(mp4|m4v|webm|mov|ogv|mkv)$/i;
const AUDIO_EXT = /\.(mp3|m4a|ogg|oga|wav|flac|aac|opus)$/i;

/** Classify a shared file for quick preview in the browser. */
export function shareMediaKind(meta) {
    const mime = String(meta?.mime ?? "").toLowerCase();
    const name = String(meta?.name ?? "");
    if (mime.startsWith("video/") || VIDEO_EXT.test(name)) return "video";
    if (mime.startsWith("audio/") || AUDIO_EXT.test(name)) return "audio";
    return "other";
}

function streamMime(meta) {
    const mime = String(meta?.mime ?? "");
    if (/^(video|audio)\/[a-z0-9.+-]+$/i.test(mime)) return mime;
    const ext = String(meta?.name ?? "")
        .split(".")
        .pop()
        ?.toLowerCase();
    const byExt = {
        mp4: "video/mp4",
        m4v: "video/mp4",
        webm: "video/webm",
        mov: "video/quicktime",
        ogv: "video/ogg",
        mkv: "video/x-matroska",
        mp3: "audio/mpeg",
        m4a: "audio/mp4",
        ogg: "audio/ogg",
        oga: "audio/ogg",
        wav: "audio/wav",
        flac: "audio/flac",
        aac: "audio/aac",
        opus: "audio/opus",
    };
    return byExt[ext] ?? "application/octet-stream";
}

/** Bounded LRU cache keyed by string, deduplicating concurrent fetches. */
function lruCache(maxBytes) {
    const entries = new Map();
    const pending = new Map();
    let held = 0;

    function put(key, bytes) {
        if (entries.has(key)) {
            held -= entries.get(key).byteLength;
            entries.delete(key);
        }
        entries.set(key, bytes);
        held += bytes.byteLength;
        while (held > maxBytes && entries.size > 1) {
            const [oldest, value] = entries.entries().next().value;
            entries.delete(oldest);
            held -= value.byteLength;
        }
        return bytes;
    }

    return {
        get(key, loader) {
            if (entries.has(key)) {
                const value = entries.get(key);
                entries.delete(key);
                entries.set(key, value);
                return Promise.resolve(value);
            }
            if (!pending.has(key)) {
                const promise = Promise.resolve()
                    .then(loader)
                    .then((bytes) => put(key, bytes))
                    .finally(() => {
                        if (pending.get(key) === promise) pending.delete(key);
                    });
                pending.set(key, promise);
            }
            return pending.get(key);
        },
        has(key) {
            return entries.has(key) || pending.has(key);
        },
        clear() {
            entries.clear();
            pending.clear();
            held = 0;
        },
    };
}

function buildProxySlices(info, meta) {
    const serverSources = info.sources ?? [];
    const metaParts = meta.parts ?? [];
    if (!serverSources.length || serverSources.length !== metaParts.length)
        throw new Error("Thông tin tệp chia sẻ không hợp lệ.");
    let start = 0;
    const slices = metaParts.map((part, index) => {
        const plainSize = Number(part.size);
        const cipherSize = Number(serverSources[index].size);
        const enc = part.enc ?? null;
        if (!Number.isSafeInteger(plainSize) || plainSize < 0)
            throw new Error("Thông tin tệp chia sẻ không hợp lệ.");
        if (enc && encryptedSize(enc.size) !== cipherSize)
            throw new Error("Kích thước tệp mã hoá không khớp.");
        if (!enc && plainSize !== cipherSize)
            throw new Error("Kích thước tệp không khớp.");
        const slice = { index, start, size: plainSize, cipherSize, enc };
        start += plainSize;
        return slice;
    });
    if (start !== meta.size) throw new Error("Tổng dung lượng tệp không khớp.");
    return slices;
}

/**
 * Create a range reader and downloader for one decoded share.
 * Works in both browsers and Node tests.
 */
export function createShareReader({
    id,
    info,
    key,
    meta,
    fetchChunk,
    fetchSlice,
}) {
    const mode = info.mode ?? "copy";
    const size = Number(meta.size ?? 0);
    const type = streamMime(meta);
    const cache = lruCache(CACHE_LIMIT);

    if (mode === "forward" || mode === "ingest" || mode === "proxy") {
        const slices = buildProxySlices(info, meta);
        const importedKeys = new Map();

        const fileKey = (slice) => {
            if (!importedKeys.has(slice.index))
                importedKeys.set(slice.index, importFileKey(slice.enc));
            return importedKeys.get(slice.index);
        };

        const rawBlock = (slice, blockIndex) => {
            const offset = blockIndex * MB;
            const limit = Math.min(MB, slice.cipherSize - offset);
            return cache.get(`p:${slice.index}:${blockIndex}`, () =>
                fetchSlice(id, slice.index, offset, limit),
            );
        };

        const readSliceRange = async (
            slice,
            relStart,
            relEnd,
            prefetch = true,
        ) => {
            if (!slice.enc) {
                const firstBlock = Math.floor(relStart / MB);
                const lastBlock = Math.floor(relEnd / MB);
                const blocks = await Promise.all(
                    Array.from({ length: lastBlock - firstBlock + 1 }, (_, i) =>
                        rawBlock(slice, firstBlock + i),
                    ),
                );
                if (prefetch && (lastBlock + 1) * MB < slice.cipherSize) {
                    const nextKey = `p:${slice.index}:${lastBlock + 1}`;
                    if (!cache.has(nextKey))
                        rawBlock(slice, lastBlock + 1).catch(() => {});
                }
                const out = new Uint8Array(relEnd - relStart + 1);
                let filled = 0;
                blocks.forEach((block, i) => {
                    const at = (firstBlock + i) * MB;
                    const from = Math.max(0, relStart - at);
                    const to = Math.min(block.length, relEnd - at + 1);
                    if (to > from) {
                        out.set(block.subarray(from, to), filled);
                        filled += to - from;
                    }
                });
                return filled === out.length ? out : out.subarray(0, filled);
            }

            const range = slice.enc.size
                ? plainRangeToCipher(slice.enc, relStart, relEnd)
                : {
                      firstChunk: 0,
                      lastChunk: 0,
                      cipherStart: 0,
                      cipherEnd: 15,
                  };
            const firstBlock = Math.floor(range.cipherStart / MB);
            const lastBlock = Math.floor(range.cipherEnd / MB);
            const blocks = await Promise.all(
                Array.from({ length: lastBlock - firstBlock + 1 }, (_, i) =>
                    rawBlock(slice, firstBlock + i),
                ),
            );
            if (prefetch && (lastBlock + 1) * MB < slice.cipherSize) {
                const nextKey = `p:${slice.index}:${lastBlock + 1}`;
                if (!cache.has(nextKey))
                    rawBlock(slice, lastBlock + 1).catch(() => {});
            }
            const cipher = new Uint8Array(
                blocks.reduce((sum, b) => sum + b.length, 0),
            );
            let pos = 0;
            for (const block of blocks) {
                cipher.set(block, pos);
                pos += block.length;
            }
            const cryptoKey = await fileKey(slice);
            const totalChunks = chunkCount(slice.enc.size);
            const out = new Uint8Array(relEnd - relStart + 1);
            let written = 0;
            const jobs = [];
            for (let i = range.firstChunk; i <= range.lastChunk; i += 1) {
                const from = i * FILE_ENC_CHUNK - firstBlock * MB;
                const length =
                    Math.min(FILE_CHUNK, slice.enc.size - i * FILE_CHUNK) + 16;
                if (from < 0 || from + length > cipher.length)
                    throw new Error("Tệp tải về bị thiếu dữ liệu.");
                jobs.push({
                    index: i,
                    isLast: i === totalChunks - 1,
                    bytes: cipher.subarray(from, from + length),
                });
            }
            const plains = await Promise.all(
                jobs.map(({ index, isLast, bytes }) =>
                    decryptFileChunk(
                        cryptoKey,
                        slice.enc,
                        index,
                        bytes,
                        isLast,
                    ),
                ),
            );
            for (let j = 0; j < jobs.length; j += 1) {
                const i = jobs[j].index;
                const plain = plains[j];
                const a = Math.max(relStart, i * FILE_CHUNK) - i * FILE_CHUNK;
                const b =
                    Math.min(relEnd + 1, (i + 1) * FILE_CHUNK) - i * FILE_CHUNK;
                out.set(plain.subarray(a, b), written);
                written += b - a;
            }
            return out;
        };

        const readRange = async (start, end) => {
            if (
                !size ||
                start < 0 ||
                start >= size ||
                (end != null && end < start)
            )
                return { error: "range", size };
            const stop = Math.min(
                size - 1,
                end ?? Infinity,
                start + ANSWER_BYTES - 1,
            );
            const pieces = [];
            let cursor = start;
            while (cursor <= stop) {
                const slice = slices.find(
                    (s) => cursor >= s.start && cursor < s.start + s.size,
                );
                if (!slice) return { error: "failed" };
                const relStart = cursor - slice.start;
                const relEnd = Math.min(slice.size - 1, stop - slice.start);
                pieces.push(
                    await readSliceRange(slice, relStart, relEnd, true),
                );
                cursor = slice.start + relEnd + 1;
            }
            const out = new Uint8Array(stop - start + 1);
            let at = 0;
            for (const piece of pieces) {
                out.set(piece, at);
                at += piece.length;
            }
            return { start, size, type, bytes: out };
        };

        const download = async (onProgress = () => {}) => {
            if (size === 0) {
                onProgress(1);
                return new Blob([], {
                    type: meta.mime || "application/octet-stream",
                });
            }
            // Fetch in 2 MiB plain windows with bounded parallelism, decrypting
            // each window and releasing raw cache as we go.
            const windowSize = 2 * MB;
            const totalWindows = Math.ceil(size / windowSize);
            const parts = new Array(totalWindows);
            let next = 0;
            let doneBytes = 0;
            onProgress(0);
            const worker = async () => {
                while (next < totalWindows) {
                    const idx = next++;
                    const start = idx * windowSize;
                    const stop = Math.min(size - 1, start + windowSize - 1);
                    const result = await readRange(start, stop);
                    if (result.error) throw new Error(result.error);
                    parts[idx] = result.bytes;
                    doneBytes += result.bytes.byteLength;
                    onProgress(Math.min(1, doneBytes / size));
                }
            };
            await Promise.all(
                Array.from(
                    { length: Math.min(DOWNLOAD_PARALLEL, totalWindows) },
                    worker,
                ),
            );
            const blob = new Blob(parts, {
                type: meta.mime || "application/octet-stream",
            });
            if (blob.size !== size)
                throw new Error("Tệp tải về không đủ dung lượng.");
            return blob;
        };

        return {
            size,
            type,
            readRange,
            download,
            clear: () => cache.clear(),
        };
    }

    // "copy" mode: encrypted chunks stored on VPS
    const chunkSize = Number(info.chunkSize ?? LEGACY_SHARE_CHUNK);
    const totalChunks = Number(info.chunks ?? 1);

    const plainChunk = (index) =>
        cache.get(`c:${index}`, async () => {
            const sealed = await fetchChunk(id, index);
            return decryptShareChunk(key, index, sealed);
        });

    async function readRange(start, end) {
        if (!size || start < 0 || start >= size || (end != null && end < start))
            return { error: "range", size };
        const stop = Math.min(
            size - 1,
            end ?? Infinity,
            start + ANSWER_BYTES - 1,
        );
        const first = Math.floor(start / chunkSize);
        const last = Math.floor(stop / chunkSize);
        const chunks = await Promise.all(
            Array.from({ length: last - first + 1 }, (_, i) =>
                plainChunk(first + i),
            ),
        );
        if (last + 1 < totalChunks && !cache.has(`c:${last + 1}`))
            plainChunk(last + 1).catch(() => {});
        const out = new Uint8Array(stop - start + 1);
        let filled = 0;
        chunks.forEach((chunk, i) => {
            const at = (first + i) * chunkSize;
            const from = Math.max(0, start - at);
            const to = Math.min(chunk.length, stop - at + 1);
            if (to > from) {
                out.set(chunk.subarray(from, to), filled);
                filled += to - from;
            }
        });
        return {
            start,
            size,
            type,
            bytes: filled === out.length ? out : out.subarray(0, filled),
        };
    }

    async function download(onProgress = () => {}) {
        const parts = new Array(totalChunks);
        let next = 0;
        let done = 0;
        onProgress(0);
        const worker = async () => {
            while (next < totalChunks) {
                const index = next++;
                const sealed = await fetchChunk(id, index);
                parts[index] = await decryptShareChunk(key, index, sealed);
                done += 1;
                onProgress(done / totalChunks);
            }
        };
        await Promise.all(
            Array.from(
                { length: Math.min(DOWNLOAD_PARALLEL, totalChunks) },
                worker,
            ),
        );
        const blob = new Blob(parts, {
            type: meta.mime || "application/octet-stream",
        });
        if (blob.size !== size)
            throw new Error("Tệp tải về không đủ dung lượng.");
        return blob;
    }

    return {
        size,
        type,
        readRange,
        download,
        clear: () => cache.clear(),
    };
}

/** URL a <video>/<audio> tag on SharePage reads from via public/sw.js. */
export function shareStreamUrl(id, name) {
    return `/share-stream/${encodeURIComponent(id)}/${encodeURIComponent(
        name || "media",
    )}`;
}

/**
 * Register public/sw.js and answer Range requests for one open share page.
 * Returns { ready: Promise<boolean>, stop() }.
 */
export function startShareStreaming(reader, shareId, streamGuard = true) {
    const sw =
        typeof navigator !== "undefined" ? navigator.serviceWorker : null;
    if (!sw) return { ready: Promise.resolve(false), stop() {} };

    const onMessage = (event) => {
        if (
            event.data?.type !== "cloudgram-share-stream" ||
            event.data.shareId !== shareId
        )
            return;
        const port = event.ports[0];
        reader
            .readRange(event.data.start, event.data.end)
            .then((reply) => {
                if (reply.error) return port.postMessage(reply);
                const copy =
                    reply.bytes.byteOffset === 0 &&
                    reply.bytes.byteLength === reply.bytes.buffer.byteLength
                        ? reply.bytes.buffer
                        : reply.bytes.slice().buffer;
                port.postMessage(
                    {
                        start: reply.start,
                        size: reply.size,
                        type: reply.type,
                        bytes: copy,
                    },
                    [copy],
                );
            })
            .catch(() => port.postMessage({ error: "failed" }));
    };

    sw.addEventListener("message", onMessage);

    const ready = (async () => {
        try {
            const reg = await sw.register(
                `/sw.js?streamGuard=${streamGuard ? "1" : "0"}`,
            );
            await sw.ready;
            if (sw.controller) return true;
            const claimed = new Promise((resolve) => {
                const timer = setTimeout(() => {
                    sw.removeEventListener("controllerchange", onControl);
                    resolve(Boolean(sw.controller));
                }, 4000);
                const onControl = () => {
                    clearTimeout(timer);
                    resolve(true);
                };
                sw.addEventListener("controllerchange", onControl, {
                    once: true,
                });
            });
            (reg.active ?? sw.controller)?.postMessage({
                type: "cloudgram-claim",
            });
            return await claimed;
        } catch {
            return false;
        }
    })();

    return {
        ready,
        stop() {
            sw.removeEventListener("message", onMessage);
            reader.clear?.();
        },
    };
}
