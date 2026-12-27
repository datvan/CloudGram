/**
 * Moving file bytes to and from Telegram, many parts in flight at once.
 *
 * GramJS sends file parts over a connection of their own (getSender borrows
 * one per DC, on the "-1" media host), but its upload goes in batches: N
 * parts, wait for all N, then the next N, so one slow part stalls the rest.
 * Here every part that lands starts the next one (Telegram's advice at
 * core.telegram.org/api/files), with 512 KB upload parts. Measured with
 * transferBench.js, that took a single large upload from about 3-4 MB/s to
 * 6-7 MB/s; more connections per DC and bigger download parts did not help,
 * so there is one connection and the knobs stay parameters for the bench.
 * (Extra connections were tried again for downloads, the way Telegram Web
 * opens three: Telegram kept closing them mid-transfer, which stalled a
 * download for half a minute. What held downloads back was decryption on the
 * page's thread, now done in workers: see services/decryptWorkers.js.)
 *
 * Upload parts are read from the File one at a time as they go out, so a
 * large file is never held in memory whole.
 *
 * A part that fails for a passing reason (a dropped connection, a timeout, a
 * server-side error) is sent again on its own, a few times with growing
 * pauses, before the whole transfer gives up; and an upload that does give up
 * can pick up where it stopped (see `resume` on uploadParts).
 */
import { Api, errors, helpers } from "telegram";
import { Buffer } from "buffer/";
import {
    CHUNK,
    ENC_CHUNK,
    chunkCount,
    encryptedSize,
    importFileKey,
    plainRangeToCipher,
} from "../services/fileCrypto";
import { decryptFileChunk } from "../services/decryptWorkers";
import { SLICE_INTEGRITY } from "../config/features";
import { ALG, hashPart, combineParts, compareSlices } from "./sliceIntegrity";

const KB = 1024;
const MB = 1024 * KB;
// GramJS's line between saveFilePart and saveBigFilePart
const BIG_FILE = 10 * MB;
// a wait longer than this goes back to the caller, which can show it
const MAX_SILENT_WAIT = 60;
// tries per request; the pauses between them double from half a second, so
// the last one goes out about 15 s after the first failed
const ATTEMPTS = 6;

export const UPLOAD_DEFAULTS = { partSize: 512 * KB, inflight: 16 };
export const DOWNLOAD_DEFAULTS = { partSize: 1 * MB, inflight: 8 };

const premiumWait = (error) =>
    Number(/^FLOOD_PREMIUM_WAIT_(\d+)$/.exec(error?.errorMessage ?? "")?.[1]);

/**
 * Telegram answered and the answer will not change on a second try: a
 * redirect (303, which the download follows itself), a bad request, an auth
 * problem. Everything else, including errors that never reached Telegram, may
 * pass.
 */
export const isFinal = (error) =>
    error instanceof errors.RPCError && error.code >= 300 && error.code < 500;

/** Requests waiting for a connection to the DC, and for Telegram's answer */
export const flight = { sender: 0, invoke: 0 };
/** The last thing Telegram made a request wait or retry for, for diagnosis */
export const trouble = { text: "", at: 0 };
const note = (text) => {
    trouble.text = text;
    trouble.at = Date.now();
};

/**
 * One request on the DC's transfer connection, retried through a dropped
 * connection, passing errors and short waits Telegram asks for. `stats`
 * counts what happened, for the benchmark.
 *
 * The sender is borrowed for every request on purpose: borrowing is what
 * keeps it alive, and GramJS drops it 30 s after it was last lent out, which
 * cut long transfers off midway.
 *
 * client.invoke already sleeps through a FLOOD_WAIT up to its threshold, so
 * one that reaches here is long and is rethrown, as is a long
 * FLOOD_PREMIUM_WAIT; both carry `seconds` so the upload queue can say so.
 */
async function call(client, request, dcId, stats, onRetry) {
    for (let attempt = 0; ; attempt += 1) {
        flight.sender += 1;
        let sender;
        try {
            sender = await client.getSender(dcId);
        } finally {
            flight.sender -= 1;
        }
        flight.invoke += 1;
        try {
            return await client.invoke(request, sender);
        } catch (error) {
            const premium = premiumWait(error);
            if (premium) {
                note(`Telegram bắt chờ ${premium} giây (giới hạn tốc độ tải)`);
                stats.waits.push(premium);
                if (premium <= MAX_SILENT_WAIT && attempt < ATTEMPTS - 1) {
                    try {
                        onRetry?.(error);
                    } catch {
                        /* Diagnostics are optional. */
                    }
                    await helpers.sleep(premium * 1000);
                    continue;
                }
                error.seconds ??= premium;
                throw error;
            }
            if (error instanceof errors.FloodWaitError) {
                note(`Telegram bắt chờ ${error.seconds} giây (FLOOD_WAIT)`);
                stats.waits.push(error.seconds);
                throw error;
            }
            note(`lỗi ${error?.errorMessage ?? error?.message}, đang thử lại`);
            if (attempt < ATTEMPTS - 1 && !isFinal(error)) {
                try {
                    onRetry?.(error);
                } catch {
                    /* Diagnostics are optional. */
                }
                if (sender.isConnected()) stats.retries += 1;
                else stats.reconnects += 1;
                await helpers.sleep(500 * 2 ** attempt);
                continue;
            }
            throw error;
        } finally {
            flight.invoke -= 1;
        }
    }
}

const newStats = () => ({ waits: [], reconnects: 0, retries: 0 });

/** At most `size` holders at once; the rest wait their turn in order. */
export function turns(size) {
    let free = size;
    const waiting = [];
    return {
        take() {
            if (free > 0) {
                free -= 1;
                return Promise.resolve();
            }
            return new Promise((resolve) => waiting.push(resolve));
        },
        give() {
            const next = waiting.shift();
            if (next) next();
            else free += 1;
        },
    };
}

// Upload parts in flight across every file at once. A 2 MB file has only
// four parts, so files going one or two at a time left the connection half
// idle; now several go together and share this many, while a big file on its
// own still gets them all. A part is read from disk only once it has a turn,
// so this also bounds the memory the uploads hold.
const UPLOAD_POOL = 16;
const uploadTurns = turns(UPLOAD_POOL);

// How far back a rate looks, so it neither jumps with every part nor lags a
// change in the connection by long.
const RATE_WINDOW = 3000;

/** Bytes a second through one direction, from the parts that landed lately. */
function rateMeter() {
    const seen = [];
    return {
        add(bytes) {
            seen.push([performance.now(), bytes]);
        },
        rate() {
            const now = performance.now();
            while (seen.length && seen[0][0] <= now - RATE_WINDOW) seen.shift();
            const bytes = seen.reduce((sum, [, n]) => sum + n, 0);
            return (bytes * 1000) / RATE_WINDOW;
        },
    };
}

/** Run `inflight` copies of `lane` and settle when all are done. */
function lanes(inflight, lane) {
    return Promise.all(Array.from({ length: inflight }, lane));
}

// ----- upload ---------------------------------------------------------------

const sentMeter = rateMeter();

export function partIntegrity(count, saved = []) {
    const hashes = Array.from({ length: count }, (_, i) => {
        const hex = saved[i];
        return typeof hex === "string" && /^[0-9a-f]{64}$/.test(hex)
            ? Uint8Array.from(hex.match(/../g), (byte) => parseInt(byte, 16))
            : undefined;
    });
    return {
        async record(index, bytes) {
            const hash = await hashPart(bytes);
            hashes[index] = hash;
            return Array.from(hash, (byte) =>
                byte.toString(16).padStart(2, "0"),
            ).join("");
        },
        async result() {
            if (hashes.some((hash) => !hash))
                return { partsHash: undefined, alg: ALG };
            return { partsHash: await combineParts(hashes), alg: ALG };
        },
    };
}

/**
 * Bytes a second Telegram confirmed receiving lately, all uploads together.
 * Measured here rather than added up per file: a file whose parts are all
 * out may wait a long while for its message to go, and its last speed is no
 * longer anything the connection is doing.
 */
export const uploadRate = () => sentMeter.rate();

/**
 * Upload a File's bytes and return the InputFile to send it with.
 *
 * `resume`, an object the caller keeps between attempts, remembers the file
 * id and which parts Telegram already has, so trying again after a failure
 * sends only what is missing. Empty it to start over.
 */
export async function uploadParts(client, file, options = {}) {
    if (client.proxyUpload) return client.proxyUpload(file, options);
    const { partSize, inflight } = { ...UPLOAD_DEFAULTS, ...options };
    const { onProgress, stats = newStats(), resume = {}, onRetry } = options;
    const size = file.size;
    const parts = Math.max(1, Math.ceil(size / partSize));
    const big = size > BIG_FILE;
    const hashing = SLICE_INTEGRITY && partSize === UPLOAD_DEFAULTS.partSize;
    if (!resume.fileId && hashing) resume.partHashes = [];
    const fileId = (resume.fileId ??= helpers.generateRandomLong());
    const done = (resume.done ??= new Set());
    const integrity = hashing ? partIntegrity(parts, resume.partHashes) : null;
    const dcId = client.session.dcId;
    const partBytes = (index) => Math.min(partSize, size - index * partSize);
    let next = 0;
    let sent = [...done].reduce((sum, index) => sum + partBytes(index), 0);
    let failed = false;
    let failure;

    await Promise.allSettled(
        Array.from({ length: inflight }, async () => {
            try {
                while (next < parts && !failed) {
                    const index = next++;
                    if (done.has(index)) continue;
                    await uploadTurns.take();
                    try {
                        await sendPart(index);
                    } finally {
                        uploadTurns.give();
                    }
                }
            } catch (error) {
                if (!failed) {
                    failed = true;
                    failure = error;
                }
            }
        }),
    );
    if (failed) throw failure;

    async function sendPart(index) {
        // another lane failed while this one waited for its turn
        if (failed) return;
        const start = index * partSize;
        const blob = file.slice(start, Math.min(size, start + partSize));
        const bytes = Buffer.from(await blob.arrayBuffer());
        const partHash = integrity
            ? await integrity.record(index, bytes)
            : undefined;
        const request = big
            ? new Api.upload.SaveBigFilePart({
                  fileId,
                  filePart: index,
                  fileTotalParts: parts,
                  bytes,
              })
            : new Api.upload.SaveFilePart({
                  fileId,
                  filePart: index,
                  bytes,
              });
        await call(client, request, dcId, stats, onRetry);
        if (integrity) (resume.partHashes ??= [])[index] = partHash;
        done.add(index);
        sentMeter.add(bytes.length);
        // This attempt already gave up and the queue sends the file again.
        // A late report would land after that retry finished and bring the
        // spinner back for good.
        if (failed) return;
        sent += bytes.length;
        onProgress?.(sent / Math.max(1, size));
    }

    const name = file.name;
    const result = big
        ? new Api.InputFileBig({ id: fileId, parts, name })
        : new Api.InputFile({ id: fileId, parts, name, md5Checksum: "" });
    if (integrity) Object.assign(result, await integrity.result());
    return result;
}

// ----- download -------------------------------------------------------------

// Download parts in flight across every file at once, so several files
// fetched together share the connection instead of piling onto it.
const downloadTurns = turns(DOWNLOAD_DEFAULTS.inflight);
const receivedMeter = rateMeter();

export async function pooledFilePart(
    client,
    target,
    index,
    partSize = DOWNLOAD_DEFAULTS.partSize,
) {
    await downloadTurns.take();
    try {
        return await filePart(client, target, index, partSize);
    } finally {
        downloadTurns.give();
    }
}

// Only complete, aligned stored parts can be authenticated. Repeated blocks
// occur when adjacent encrypted ranges overlap; hash each stored part once.
export function downloadIntegrity(record, size, slice, total) {
    if (!SLICE_INTEGRITY || !record?.partsHash || record.alg !== ALG)
        return null;
    const partSize = 512 * KB;
    if (!Number.isSafeInteger(size) || size < 0) return null;
    const hashes = new Array(Math.max(1, Math.ceil(size / partSize)));
    let valid = true;
    return {
        async add(bytes, offset) {
            if (
                !valid ||
                offset % partSize ||
                offset < 0 ||
                offset + bytes.length > size
            ) {
                valid = false;
                return;
            }
            for (let at = 0; at < bytes.length; at += partSize) {
                const index = (offset + at) / partSize;
                const length = Math.min(partSize, size - offset - at);
                if (bytes.length - at < length) {
                    valid = false;
                    return;
                }
                if (!hashes[index])
                    hashes[index] = await hashPart(
                        bytes.subarray(at, at + length),
                    );
            }
        },
        async finish() {
            if (!size && valid) hashes[0] = await hashPart(new Uint8Array());
            if (!valid || Array.from(hashes).some((hash) => !hash)) return;
            const partsHash = await combineParts(hashes);
            if (
                !compareSlices(
                    [{ ...record, size }],
                    [{ index: 0, size, partsHash }],
                ).ok
            ) {
                const error = new Error(
                    `Slice ${slice} of ${total} is damaged (hash mismatch)`,
                );
                error.code = "SLICE_HASH_MISMATCH";
                error.slice = slice;
                error.total = total;
                throw error;
            }
        },
    };
}

/** Bytes a second arriving lately, all downloads together. */
export const downloadRate = () => receivedMeter.rate();

/**
 * Download and decrypt an entire encrypted file by reading each 1 MiB
 * ciphertext block once in parallel batches, avoiding the 3x re-read and
 * serial round-trips of calling `encryptedRange` per 512 KiB chunk.
 */
export async function downloadEncrypted(
    client,
    file,
    enc,
    {
        write,
        onProgress,
        integrity,
        check,
        batchBlocks = DOWNLOAD_DEFAULTS.inflight,
    } = {},
) {
    if ((file.cipherSize ?? file.size) !== encryptedSize(enc.size))
        throw new Error("Encrypted file size mismatch");
    const key = await importFileKey(enc);
    if (!enc.size) {
        check?.();
        const block = await pooledFilePart(client, file, 0, MB);
        check?.();
        if (integrity) await integrity.add(block, 0);
        if (block.length < 16) throw new Error("Encrypted file truncated");
        await decryptFileChunk(key, enc, 0, block.subarray(0, 16), true);
        onProgress?.(0);
        return write ? null : new Uint8Array(0);
    }

    const totalCipher = encryptedSize(enc.size);
    const totalBlocks = Math.ceil(totalCipher / MB);
    const totalChunks = chunkCount(enc.size);
    const out = write ? null : new Uint8Array(enc.size);
    let carry = new Uint8Array(0);
    let chunkIndex = 0;
    let written = 0;

    for (
        let blockStart = 0;
        blockStart < totalBlocks;
        blockStart += batchBlocks
    ) {
        check?.();
        const count = Math.min(batchBlocks, totalBlocks - blockStart);
        const blocks = await Promise.all(
            Array.from({ length: count }, (_, i) =>
                pooledFilePart(client, file, blockStart + i, MB),
            ),
        );
        check?.();
        if (integrity) {
            for (const [i, block] of blocks.entries()) {
                await integrity.add(block, (blockStart + i) * MB);
                check?.();
            }
        }
        const combinedLen =
            carry.length + blocks.reduce((sum, b) => sum + b.length, 0);
        const combined = new Uint8Array(combinedLen);
        combined.set(carry, 0);
        let pos = carry.length;
        for (const block of blocks) {
            combined.set(block, pos);
            pos += block.length;
        }

        const jobs = [];
        let cursor = 0;
        while (chunkIndex < totalChunks) {
            const plainLen = Math.min(CHUNK, enc.size - chunkIndex * CHUNK);
            const cipherLen = plainLen + 16;
            if (cursor + cipherLen > combined.length) break;
            const index = chunkIndex++;
            const isLast = index === totalChunks - 1;
            const slice = combined.subarray(cursor, cursor + cipherLen);
            cursor += cipherLen;
            jobs.push({ index, isLast, slice });
        }
        carry = combined.slice(cursor);

        const decrypted = await Promise.all(
            jobs.map(({ index, isLast, slice }) =>
                decryptFileChunk(key, enc, index, slice, isLast),
            ),
        );
        check?.();
        for (const plain of decrypted) {
            if (write) await write(plain, written);
            else out.set(plain, written);
            written += plain.length;
            check?.();
            onProgress?.(written);
        }
    }

    if (chunkIndex !== totalChunks || carry.length !== 0)
        throw new Error("Encrypted file truncated");
    return out;
}

/** Read and authenticate whole encrypted chunks before returning a plaintext range. */
export async function encryptedRange(client, file, enc, start, end, integrity) {
    if ((file.cipherSize ?? file.size) !== encryptedSize(enc.size))
        throw new Error("Encrypted file size mismatch");
    const range = enc.size
        ? plainRangeToCipher(enc, start, end)
        : { firstChunk: 0, lastChunk: 0, cipherStart: 0, cipherEnd: 15 };
    const firstBlock = Math.floor(range.cipherStart / MB);
    const lastBlock = Math.floor(range.cipherEnd / MB);
    const blocks = await Promise.all(
        Array.from({ length: lastBlock - firstBlock + 1 }, (_, i) =>
            filePart(client, file, firstBlock + i, MB),
        ),
    );
    if (integrity) {
        for (const [i, block] of blocks.entries())
            await integrity.add(block, (firstBlock + i) * MB);
    }
    const cipher = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
    let offset = 0;
    for (const block of blocks) {
        cipher.set(block, offset);
        offset += block.length;
    }
    const key = await importFileKey(enc);
    const out = new Uint8Array(end - start + 1);
    let written = 0;
    for (let i = range.firstChunk; i <= range.lastChunk; i += 1) {
        const from = i * ENC_CHUNK - firstBlock * MB;
        const length = Math.min(CHUNK, enc.size - i * CHUNK) + 16;
        if (from < 0 || from + length > cipher.length)
            throw new Error("Encrypted file truncated");
        const plain = await decryptFileChunk(
            key,
            enc,
            i,
            cipher.subarray(from, from + length),
            i === chunkCount(enc.size) - 1,
        );
        const a = Math.max(start, i * CHUNK) - i * CHUNK;
        const b = Math.min(end + 1, (i + 1) * CHUNK) - i * CHUNK;
        out.set(plain.subarray(a, b), written);
        written += b - a;
    }
    return out;
}

/**
 * One part of a file, `partSize` bytes from part `index`, for reading a file
 * piece by piece (video streaming) rather than whole. `target` is
 * `{ location, dcId }`; its dcId follows the file to another data center.
 */
export async function filePart(
    client,
    target,
    index,
    partSize = DOWNLOAD_DEFAULTS.partSize,
) {
    if (MB % partSize !== 0) throw new Error("Part size must divide 1 MB");
    for (;;) {
        const request = new Api.upload.GetFile({
            location: target.location,
            offset: helpers.returnBigInt(index * partSize),
            limit: partSize,
            precise: false,
            cdnSupported: false,
        });
        try {
            const result = await call(client, request, target.dcId, newStats());
            if (!(result instanceof Api.upload.File))
                throw new Error("Unexpected file redirect");
            receivedMeter.add(result.bytes.length);
            return result.bytes;
        } catch (error) {
            if (error instanceof errors.FileMigrateError) {
                target.dcId = error.newDc;
                continue;
            }
            throw error;
        }
    }
}

/**
 * Fetch a file's bytes from `location` on `dcId`.
 *
 * Parts may be up to 1 MB as long as each stays inside one 1 MB block, which
 * a part size that divides 1 MB at aligned offsets always does. Rejects on
 * anything unexpected so the caller can fall back to GramJS's own path.
 *
 * The bytes come back as one Uint8Array, unless `write(bytes, offset)` is
 * given: then each part goes there as it lands (a file on disk, for what is
 * too big to hold in memory) and nothing is returned.
 */
export async function downloadParts(
    client,
    { location, dcId, size },
    options = {},
) {
    const { partSize, inflight } = { ...DOWNLOAD_DEFAULTS, ...options };
    const { onProgress, stats = newStats(), write, integrity } = options;
    // the bench measures settings one at a time, outside the shared pool
    const pool = options.inflight ? null : downloadTurns;
    if (MB % partSize !== 0) throw new Error("Part size must divide 1 MB");
    const out = write ? null : new Uint8Array(size);
    const parts = Math.ceil(size / partSize);
    let next = 0;
    let done = 0;
    let failed = false;

    async function fetchPart(index) {
        const request = new Api.upload.GetFile({
            location,
            offset: helpers.returnBigInt(index * partSize),
            limit: partSize,
            precise: false,
            cdnSupported: false,
        });
        for (;;) {
            try {
                const result = await call(client, request, dcId, stats);
                if (!(result instanceof Api.upload.File))
                    throw new Error("Unexpected file redirect");
                return result.bytes;
            } catch (error) {
                // the file lives on another data center; every lane follows
                if (error instanceof errors.FileMigrateError) {
                    dcId = error.newDc;
                    continue;
                }
                throw error;
            }
        }
    }

    // once one part fails the rest stop, so the fallback is not left
    // competing with requests whose bytes nobody will read
    await lanes(inflight, async () => {
        while (next < parts && !failed) {
            const index = next++;
            await pool?.take();
            try {
                // another lane failed while this one waited for its turn
                if (failed) return;
                const bytes = await fetchPart(index);
                // the download gave up meanwhile; a late report would put
                // its spinner back after the fallback finished
                if (failed) return;
                const expected = Math.min(partSize, size - index * partSize);
                if (bytes.length !== expected)
                    throw new Error(`Part ${index} came back short`);
                if (integrity) await integrity.add(bytes, index * partSize);
                receivedMeter.add(bytes.length);
                if (write) await write(bytes, index * partSize);
                else out.set(bytes, index * partSize);
                done += bytes.length;
                onProgress?.(done);
            } catch (error) {
                failed = true;
                throw error;
            } finally {
                pool?.give();
            }
        }
    });
    return out;
}
