import { validateParity } from "../utils/recoveryIds.js";
import { combineParts, hashPart } from "../utils/sliceIntegrity.js";
import { DocumentStoreError, PART } from "./documentStore.js";
import { encryptedSize } from "./fileCrypto.js";
import { tableTrusted } from "./recoveryIndex.js";

export async function scanShards({
    record,
    store,
    index,
    signal,
    onProgress,
    readAhead = 6,
}) {
    const checkAbort = () => {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    };
    const pending = [];
    try {
        checkAbort();
        if (
            !validateParity(record?.parity).ok ||
            record.parts?.length !== record.parity.k
        )
            throw new Error("Invalid parity record");
        const { k, m, shardSize } = record.parity;
        const entries = [...record.parts, ...record.parity.parts];
        const shards = entries.map((entry, i) => ({
            kind: i < k ? "data" : "parity",
            ordinal: i < k ? i : i - k,
            id: entry.id,
            expectedSize:
                i < k && entry.enc ? encryptedSize(entry.size) : entry.size,
            status: "ok",
            whole: false,
            badParts: [],
        }));
        const docs = await store.getDocuments(shards.map((s) => s.id));
        checkAbort();
        const tables = await Promise.all(
            shards.map(async (shard, i) => {
                const candidate = index?.shards?.find(
                    (s) => s.kind === shard.kind && s.ordinal === shard.ordinal,
                );
                if (
                    !candidate ||
                    candidate.size !== shard.expectedSize ||
                    candidate.partHashes?.length !==
                        Math.max(1, Math.ceil(shard.expectedSize / PART)) ||
                    (entries[i].partsHash
                        ? candidate.partsHash !== entries[i].partsHash
                        : candidate.id !== entries[i].id) ||
                    !(await tableTrusted(candidate))
                )
                    return null;
                return candidate.partHashes;
            }),
        );
        checkAbort();
        shards.forEach((shard, i) => {
            if (!docs[i] || docs[i].id !== shard.id) {
                shard.status = "bad";
                shard.whole = true;
                shard.reason = "missing";
            } else if (docs[i].size !== shard.expectedSize) {
                shard.status = "bad";
                shard.reason = "size";
            }
        });
        const hashes = shards.map(() => []);
        const unreadable = shards.map(() => false);
        const nParts = Math.ceil(shardSize / PART);
        const windowSize = Number.isFinite(readAhead)
            ? Math.max(1, Math.min(16, Math.floor(readAhead)))
            : 6;
        let next = 0;
        let readFailed = false;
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
                        shards.map((shard) => {
                            if (
                                readFailed ||
                                signal?.aborted ||
                                shard.whole ||
                                p * PART >= shard.expectedSize
                            )
                                return null;
                            return (async () => {
                                try {
                                    return await store.readPart(shard.id, p, {
                                        signal,
                                    });
                                } catch (error) {
                                    if (
                                        error instanceof DocumentStoreError &&
                                        ["MISSING", "RANGE"].includes(
                                            error.code,
                                        )
                                    )
                                        return null;
                                    readFailed = true;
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
            const failed = results.find(
                (result) => result.status === "rejected",
            );
            if (failed) throw failed.reason;
            for (let i = 0; i < shards.length; i++) {
                const shard = shards[i];
                const length = Math.max(
                    0,
                    Math.min(PART, shard.expectedSize - p * PART),
                );
                if (shard.whole || !length) continue;
                const bytes = results[i].value;
                if (!(bytes instanceof Uint8Array) || bytes.length !== length) {
                    unreadable[i] = true;
                    if (tables[i]) shard.badParts.push(p);
                    shard.status = "bad";
                    shard.reason ??= "unreadable";
                    continue;
                }
                const hash = await hashPart(bytes);
                checkAbort();
                hashes[i].push(hash);
                if (
                    tables[i] &&
                    !hash.every((byte, j) => byte === tables[i][p][j])
                ) {
                    shard.status = "bad";
                    shard.reason ??= "hash";
                    shard.badParts.push(p);
                }
            }
            onProgress?.((p + 1) / nParts);
            checkAbort();
            fillWindow();
        }
        for (let i = 0; i < shards.length; i++) {
            const shard = shards[i];
            if (shard.reason === "size" && shard.badParts.length === 0) {
                shard.whole = true;
            }
            if (shard.whole || tables[i]) continue;
            if (shard.expectedSize === 0)
                hashes[i].push(await hashPart(new Uint8Array()));
            checkAbort();
            if (
                unreadable[i] ||
                (entries[i].partsHash &&
                    (await combineParts(hashes[i])) !== entries[i].partsHash)
            ) {
                shard.status = "bad";
                shard.whole = true;
                shard.reason ??= unreadable[i] ? "unreadable" : "hash";
                shard.badParts = [];
            } else if (!entries[i].partsHash && shard.status !== "bad")
                shard.status = "unknown";
            if (shard.status === "bad" && !shard.whole) {
                shard.whole = true;
                shard.badParts = [];
            }
        }
        checkAbort();
        const badShardCount = shards.filter((s) => s.status === "bad").length;
        const unknown = shards.some((s) => s.status === "unknown");
        const unrecoverableParts = [];
        let worst = { part: 0, count: 0 };
        for (let p = 0; p < nParts; p++) {
            const count = shards.filter(
                (s) =>
                    s.status === "bad" &&
                    p * PART < s.expectedSize &&
                    (s.whole || s.badParts.includes(p)),
            ).length;
            if (count > worst.count) worst = { part: p, count };
            if (count > m && unrecoverableParts.length < 20)
                unrecoverableParts.push(p);
        }
        return {
            shards,
            verdict: {
                ok: badShardCount === 0 && !unknown,
                unknown,
                recoverable:
                    badShardCount > 0 && unrecoverableParts.length === 0,
                badShardCount,
                worst,
                unrecoverableParts,
            },
            usedIndex: tables.some(Boolean),
            indexMissing: !index,
        };
    } catch (error) {
        await Promise.allSettled(pending);
        checkAbort();
        throw error;
    }
}
