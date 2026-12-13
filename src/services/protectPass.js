import { PARITY, SLICE_INTEGRITY } from "../config/features.js";
import { buildParityName, validateParity } from "../utils/recoveryIds.js";
import { ALG, combineParts, hashPart } from "../utils/sliceIntegrity.js";
import { encryptedSize } from "./fileCrypto.js";
import { PART } from "./documentStore.js";

export class ProtectError extends Error {
    constructor(code, badSlices = []) {
        super(
            badSlices.length ? `${code}: slices ${badSlices.join(", ")}` : code,
        );
        this.name = "ProtectError";
        this.code = code;
        this.badSlices = badSlices;
    }
}

export async function runProtectPass({
    record,
    store,
    coder,
    openSink,
    m,
    signal,
    onProgress,
    estimateFreeBytes,
    uuid,
    readAhead = 6,
}) {
    const checkAbort = () => {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    };
    const sinks = [];
    const pending = [];
    try {
        checkAbort();
        if (!SLICE_INTEGRITY || !PARITY) throw new ProtectError("DISABLED");
        const parts = record?.parts;
        if (!Array.isArray(parts) || parts.length < 2)
            throw new ProtectError("NOT_SPLIT");
        const k = parts.length;
        if (![1, 2].includes(m)) throw new ProtectError("BAD_LEVEL");
        if (k + m > 255) throw new ProtectError("TOO_MANY");
        if (validateParity(record.parity).ok) throw new ProtectError("ALREADY");
        const sizes = parts.map((part) =>
            part.enc ? encryptedSize(part.size) : part.size,
        );
        const shardSize = Math.max(...sizes);
        const free = await estimateFreeBytes();
        checkAbort();
        if (free < 1.1 * m * shardSize) throw new ProtectError("NO_SPACE");
        const docs = await store.getDocuments(parts.map((part) => part.id));
        checkAbort();
        const bad = parts.flatMap((part, i) =>
            !docs[i] || docs[i].id !== part.id || docs[i].size !== sizes[i]
                ? [i + 1]
                : [],
        );
        if (bad.length) throw new ProtectError("SOURCE_DAMAGED", bad);
        const id = uuid ?? crypto.randomUUID();
        for (let i = 0; i < m; i++) {
            const sink = await openSink(buildParityName(id, i + 1));
            sinks.push(sink);
            checkAbort();
        }
        const hashes = Array.from({ length: k + m }, () => []);
        const nParts = Math.ceil(shardSize / PART);
        const windowSize = Number.isFinite(readAhead)
            ? Math.max(1, Math.min(16, Math.floor(readAhead)))
            : 6;
        let next = 0;
        let readFailed = false;
        const fillWindow = () => {
            // At most readAhead * (k + m) 512 KiB parts outstanding,
            // plus the column being processed.
            while (
                next < nParts &&
                pending.length < windowSize &&
                !readFailed
            ) {
                checkAbort();
                const p = next++;
                pending.push(
                    Promise.allSettled(
                        parts.map((part, i) =>
                            !readFailed &&
                            !signal?.aborted &&
                            p * PART < sizes[i]
                                ? (async () => {
                                      try {
                                          return await store.readPart(
                                              part.id,
                                              p,
                                              { signal },
                                          );
                                      } catch (error) {
                                          readFailed = true;
                                          throw error;
                                      }
                                  })()
                                : new Uint8Array(),
                        ),
                    ),
                );
            }
        };
        fillWindow();
        for (let p = 0; p < nParts; p++) {
            checkAbort();
            const results = await pending.shift();
            checkAbort();
            const failed = results.find(
                (result) => result.status === "rejected",
            );
            if (failed) throw failed.reason;
            const column = results.map((result) => result.value);
            const wrong = column.flatMap((bytes, i) =>
                bytes.length !==
                Math.max(0, Math.min(PART, sizes[i] - p * PART))
                    ? [i + 1]
                    : [],
            );
            if (wrong.length) throw new ProtectError("SOURCE_DAMAGED", wrong);
            for (let i = 0; i < k; i++) {
                if (column[i].length) {
                    hashes[i].push(await hashPart(column[i]));
                    checkAbort();
                }
            }
            const parity = await coder.encode(column, m);
            checkAbort();
            for (let i = 0; i < m; i++) {
                hashes[k + i].push(await hashPart(parity[i]));
                checkAbort();
                await sinks[i].append(parity[i]);
                checkAbort();
            }
            onProgress?.((p + 1) / nParts);
            checkAbort();
            fillWindow();
        }
        const shards = [];
        const dataHashSource = [];
        const badHashes = [];
        for (let i = 0; i < k + m; i++) {
            if (i < k && sizes[i] === 0) {
                hashes[i].push(await hashPart(new Uint8Array()));
                checkAbort();
            }
            const partsHash = await combineParts(hashes[i]);
            checkAbort();
            if (i < k) {
                const original = parts[i];
                if (
                    original.partsHash &&
                    ((original.alg && original.alg !== ALG) ||
                        original.partsHash !== partsHash)
                )
                    badHashes.push(i + 1);
                // Missing hashes are trust on first read, not upload verification.
                dataHashSource.push(original.partsHash ? "upload" : "readback");
            }
            shards.push({
                kind: i < k ? "data" : "parity",
                ordinal: i < k ? i : i - k,
                size: i < k ? sizes[i] : shardSize,
                partsHash,
                alg: ALG,
                partHashes: hashes[i],
            });
        }
        if (badHashes.length)
            throw new ProtectError("SOURCE_DAMAGED", badHashes);
        const parityFiles = [];
        for (let i = 0; i < m; i++) {
            const file = await sinks[i].finalize();
            checkAbort();
            parityFiles.push({
                ordinal: i,
                size: file.size,
                readPart: file.readPart,
            });
        }
        let discarded;
        return {
            uuid: id,
            k,
            m,
            shardSize,
            shards,
            parityFiles,
            dataHashSource,
            discard: async () => {
                discarded ??= Promise.all(sinks.map((sink) => sink.discard()));
                await discarded;
            },
        };
    } catch (error) {
        await Promise.allSettled(pending);
        await Promise.allSettled(sinks.map((sink) => sink.discard()));
        if (signal?.aborted) checkAbort();
        if (error?.code === "OFFLINE" || error?.code === "MISSING")
            throw new ProtectError(error.code);
        throw error;
    }
}
