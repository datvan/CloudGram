import { validateParity } from "../utils/recoveryIds.js";
import { ALG, combineParts, hashPart } from "../utils/sliceIntegrity.js";
import { DocumentStoreError, PART } from "./documentStore.js";
import { encryptedSize } from "./fileCrypto.js";
import { tableTrusted } from "./recoveryIndex.js";

export class RebuildError extends Error {
    constructor(code, details = {}) {
        super(code);
        this.name = "RebuildError";
        this.code = code;
        Object.assign(this, details);
    }
}

export async function rebuildShards({
    record,
    store,
    coder,
    openSink,
    scan,
    index,
    signal,
    onProgress,
    estimateFreeBytes,
    readAhead = 6,
}) {
    const sinks = [];
    const pending = [];
    const checkAbort = () => {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    };
    try {
        checkAbort();
        if (
            !validateParity(record?.parity).ok ||
            record.parts?.length !== record.parity.k
        )
            throw new Error("Invalid parity record");
        const { k, m, shardSize, uuid } = record.parity;
        const entries = [...record.parts, ...record.parity.parts];
        const shards = entries.map((entry, i) => ({
            kind: i < k ? "data" : "parity",
            ordinal: i < k ? i : i - k,
            id: entry.id,
            expectedSize:
                i < k && entry.enc ? encryptedSize(entry.size) : entry.size,
        }));
        if (
            !Array.isArray(scan?.shards) ||
            scan.shards.length !== shards.length ||
            shards.some(
                (s, i) =>
                    s.kind !== scan.shards[i].kind ||
                    s.ordinal !== scan.shards[i].ordinal ||
                    s.id !== scan.shards[i].id ||
                    s.expectedSize !== scan.shards[i].expectedSize,
            )
        )
            throw new Error("Invalid scan");
        const bad = scan.shards.filter((s) => s.status === "bad");
        if (!bad.length)
            throw new RebuildError(
                scan.verdict.unknown ? "UNKNOWN" : "NOTHING_TO_DO",
            );
        if (scan.verdict.recoverable === false)
            throw new RebuildError("UNRECOVERABLE", {
                unrecoverableParts: scan.verdict.unrecoverableParts,
                badShards: bad,
            });
        const indexMatches =
            index?.uuid === uuid &&
            index.k === k &&
            index.m === m &&
            index.shardSize === shardSize &&
            Array.isArray(index.shards) &&
            index.shards.length === shards.length &&
            shards.every((s) =>
                index.shards.some(
                    (t) =>
                        t.kind === s.kind &&
                        t.ordinal === s.ordinal &&
                        t.size === s.expectedSize,
                ),
            );
        const candidates = shards.map((s) =>
            indexMatches
                ? index.shards.find(
                      (t) => t.kind === s.kind && t.ordinal === s.ordinal,
                  )
                : null,
        );
        const tables = await Promise.all(
            shards.map(async (s, i) => {
                const candidate = candidates[i];
                if (
                    !candidate ||
                    candidate.partHashes?.length !==
                        Math.max(1, Math.ceil(s.expectedSize / PART)) ||
                    (entries[i].partsHash
                        ? candidate.partsHash !== entries[i].partsHash
                        : candidate.id !== entries[i].id) ||
                    !(await tableTrusted(candidate))
                )
                    return null;
                return candidate;
            }),
        );
        checkAbort();
        const expected = shards.map((s, i) =>
            entries[i].alg === ALG && entries[i].partsHash
                ? entries[i].partsHash
                : s.kind === "data"
                  ? candidates[i]?.id === entries[i].id &&
                    candidates[i]?.alg === ALG &&
                    /^[0-9a-f]{64}$/.test(candidates[i]?.partsHash)
                      ? candidates[i].partsHash
                      : null
                  : null,
        );
        if (scan.shards.some((s, i) => s.status === "bad" && !expected[i]))
            throw new RebuildError("UNVERIFIABLE");
        const free = await estimateFreeBytes();
        checkAbort();
        if (
            free <
            1.1 *
                scan.shards.reduce(
                    (sum, s, i) =>
                        sum + (s.status === "bad" ? shards[i].expectedSize : 0),
                    0,
                )
        )
            throw new RebuildError("NO_SPACE");
        for (let i = 0; i < shards.length; i++) {
            if (scan.shards[i].status === "bad") {
                const sink = await openSink(
                    `${shards[i].kind}-${shards[i].ordinal}`,
                );
                sinks.push({ i, sink });
                checkAbort();
            }
        }
        const hashes = shards.map(() => []);
        const nParts = Math.ceil(shardSize / PART);
        const windowSize = Number.isFinite(readAhead)
            ? Math.max(1, Math.min(16, Math.floor(readAhead)))
            : 6;
        let next = 0,
            readFailed = false;
        const erased = (i, p) =>
            scan.shards[i].status === "bad" &&
            p * PART < shards[i].expectedSize &&
            (scan.shards[i].whole || scan.shards[i].badParts.includes(p));
        const fillWindow = () => {
            while (
                next < nParts &&
                pending.length < windowSize &&
                !readFailed
            ) {
                checkAbort();
                const p = next++;
                pending.push(
                    Promise.allSettled(
                        shards.map((s, i) => {
                            if (
                                readFailed ||
                                signal?.aborted ||
                                erased(i, p) ||
                                p * PART >= s.expectedSize
                            )
                                return null;
                            return (async () => {
                                try {
                                    return await store.readPart(s.id, p, {
                                        signal,
                                    });
                                } catch (error) {
                                    readFailed = true;
                                    if (
                                        error instanceof DocumentStoreError &&
                                        ["MISSING", "RANGE"].includes(
                                            error.code,
                                        )
                                    )
                                        throw new RebuildError(
                                            "SOURCE_CHANGED",
                                            { shard: s, part: p },
                                        );
                                    throw error;
                                }
                            })();
                        }),
                    ),
                );
            }
        };
        fillWindow();
        for (let p = 0; p < nParts; p++) {
            checkAbort();
            const results = await pending.shift();
            checkAbort();
            const failure = results.find((r) => r.status === "rejected");
            if (failure) throw failure.reason;
            const missing = shards.map((_, i) => erased(i, p));
            if (missing.filter(Boolean).length > m)
                throw new RebuildError("UNRECOVERABLE", {
                    unrecoverableParts: [p],
                    badShards: bad,
                });
            const column = [];
            for (let i = 0; i < shards.length; i++) {
                const size = Math.max(
                    0,
                    Math.min(PART, shards[i].expectedSize - p * PART),
                );
                if (missing[i]) {
                    column.push(null);
                    continue;
                }
                if (!size) {
                    column.push(new Uint8Array());
                    continue;
                }
                const bytes = results[i].value;
                if (!(bytes instanceof Uint8Array) || bytes.length !== size)
                    throw new RebuildError("SOURCE_CHANGED", {
                        shard: shards[i],
                        part: p,
                    });
                const hash = await hashPart(bytes);
                checkAbort();
                if (
                    tables[i] &&
                    !hash.every((b, j) => b === tables[i].partHashes[p][j])
                )
                    throw new RebuildError("SOURCE_CHANGED", {
                        shard: shards[i],
                        part: p,
                    });
                hashes[i].push(hash);
                column.push(bytes);
            }
            let data = column.slice(0, k);
            if (data.some((part) => part === null)) {
                data = await coder.rebuild({
                    k,
                    m,
                    parts: data.map((x) => x?.slice() ?? null),
                    parity: column.slice(k).map((x) => x?.slice() ?? null),
                    length: Math.min(PART, shardSize - p * PART),
                });
                checkAbort();
            }
            let parity;
            if (missing.slice(k).some(Boolean)) {
                parity = await coder.encode(
                    data.map((x) => x.slice()),
                    m,
                );
                checkAbort();
            }
            for (const { i, sink } of sinks) {
                const size = Math.max(
                    0,
                    Math.min(PART, shards[i].expectedSize - p * PART),
                );
                if (!size) continue;
                const bytes = missing[i]
                    ? (i < k ? data[i] : parity[i - k]).slice(0, size)
                    : column[i];
                if (!(bytes instanceof Uint8Array) || bytes.length !== size)
                    throw new RebuildError("REBUILD_MISMATCH");
                if (missing[i]) hashes[i].push(await hashPart(bytes));
                await sink.append(bytes);
                checkAbort();
            }
            onProgress?.((p + 1) / nParts);
            checkAbort();
            fillWindow();
        }
        const output = [];
        for (let i = 0; i < shards.length; i++) {
            if (!shards[i].expectedSize)
                hashes[i].push(await hashPart(new Uint8Array()));
            const partsHash = await combineParts(hashes[i]);
            checkAbort();
            const isBad = scan.shards[i].status === "bad";
            if (expected[i] && partsHash !== expected[i])
                throw new RebuildError(
                    isBad ? "REBUILD_MISMATCH" : "SOURCE_CHANGED",
                    { shard: shards[i] },
                );
            if (
                isBad &&
                tables[i] &&
                hashes[i].some(
                    (h, p) =>
                        !h.every((b, j) => b === tables[i].partHashes[p][j]),
                )
            )
                throw new RebuildError("REBUILD_MISMATCH", {
                    shard: shards[i],
                });
            output.push({
                kind: shards[i].kind,
                ordinal: shards[i].ordinal,
                partsHash,
                alg: ALG,
                partHashes: hashes[i],
            });
        }
        const rebuilt = [];
        for (const { i, sink } of sinks) {
            const file = await sink.finalize();
            checkAbort();
            rebuilt.push({
                ...output[i],
                expectedSize: shards[i].expectedSize,
                file,
                discard: () => sink.discard(),
            });
        }
        return { rebuilt, shards: output, usedIndex: tables.some(Boolean) };
    } catch (error) {
        await Promise.allSettled(pending);
        await Promise.allSettled(sinks.map(({ sink }) => sink.discard()));
        checkAbort();
        throw error;
    }
}
