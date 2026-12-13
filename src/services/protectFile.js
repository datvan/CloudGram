import { PART } from "./documentStore.js";
import { unreferencedOrphans } from "../utils/orphans.js";
import { runProtectPass, ProtectError } from "./protectPass.js";
import { encodeIndex, indexHash } from "./recoveryIndex.js";
import { ALG, combineParts, hashPart } from "../utils/sliceIntegrity.js";
import {
    buildParityName,
    buildIndexName,
    buildCaption,
    validateParity,
} from "../utils/recoveryIds.js";

const sameParts = (record, parts) =>
    Array.isArray(record?.parts) &&
    Array.isArray(parts) &&
    record.parts.length === parts.length &&
    record.parts.every(
        (p, i) => p.id === parts[i].id && p.size === parts[i].size,
    );
const live = (r) => r?.type === "file" && !r.deleted;
const abort = (signal) => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
};

export function backfillReadbackHashes({
    update,
    getSnapshot,
    startedParts,
    shards,
    dataHashSource,
}) {
    if (!update || !getSnapshot) return;
    for (const record of getSnapshot().records.filter(
        (r) => live(r) && sameParts(r, startedParts),
    )) {
        const parts = record.parts.map((part, i) =>
            dataHashSource[i] === "readback" && !part.partsHash
                ? {
                      ...part,
                      partsHash: shards[i].partsHash,
                      alg: shards[i].alg,
                      hashSource: "readback",
                  }
                : part,
        );
        if (parts.some((part, i) => part !== record.parts[i]))
            update(
                record.id,
                { parts },
                { preserveModifiedAt: true, preserveContentHash: true },
            );
    }
}

export async function protectFile({
    recordId,
    getRecord,
    store,
    coder,
    openSink,
    estimateFreeBytes,
    journal,
    commit,
    key,
    m,
    signal,
    onProgress,
    readAhead,
    update,
    getSnapshot,
}) {
    const record = await getRecord(recordId);
    abort(signal);
    const startedParts = record.parts.map(({ id, size }) => ({ id, size }));
    const jobId = crypto.randomUUID();
    let pass,
        started = false,
        sent = false,
        committed = false;
    const abandon = async () => {
        if (started && !committed) {
            await journal.abandon(jobId);
            started = false;
        }
    };
    try {
        pass = await runProtectPass({
            record,
            store,
            coder,
            openSink,
            m,
            signal,
            estimateFreeBytes,
            readAhead,
            uuid: jobId,
            onProgress: (value) => onProgress?.(value * 0.6),
        });
        abort(signal);
        const { k, shardSize, shards, parityFiles } = pass;
        await journal.startJob({
            jobId,
            fileId: record.id,
            kind: "protect",
            uuid: jobId,
            k,
            m,
            plannedShards: [
                ...parityFiles.map((file, ordinal) => ({
                    kind: "parity",
                    ordinal,
                    size: file.size,
                })),
                { kind: "index", ordinal: 0 },
            ],
        });
        started = true;
        abort(signal);
        let uploadedBytes = 0;
        // Index size becomes known after parity IDs exist. Progress remains monotonic.
        let lastProgress = 0.6;
        const progress = (bytes, total) => {
            lastProgress = Math.max(
                lastProgress,
                0.6 + 0.4 * Math.min(1, (uploadedBytes + bytes) / total),
            );
            onProgress?.(lastProgress);
        };
        const parityParts = [];
        for (let i = 0; i < m; i++) {
            const file = parityFiles[i];
            const result = await store.uploadDocument({
                name: buildParityName(jobId, i + 1),
                mime: "application/octet-stream",
                caption: buildCaption("parity", jobId),
                size: file.size,
                readPart: (index) => file.readPart(index),
                signal,
                onProgress: (bytes) => progress(bytes, m * shardSize + PART),
            });
            sent = true;
            await journal.markSent(jobId, {
                ordinal: i,
                kind: "parity",
                ...result,
            });
            abort(signal);
            if (
                result.partsHash !== shards[k + i].partsHash ||
                result.size !== file.size ||
                result.alg !== shards[k + i].alg
            ) {
                await abandon();
                throw new ProtectError("UPLOAD_MISMATCH");
            }
            parityParts.push({ ...result, hashSource: "upload" });
            uploadedBytes += file.size;
        }
        const verify = async (parts) => {
            const docs = await store.getDocuments(parts.map((p) => p.id));
            abort(signal);
            if (
                parts.some(
                    (p, i) =>
                        !docs[i] ||
                        docs[i].id !== p.id ||
                        docs[i].size !== p.size,
                )
            ) {
                await abandon();
                throw new ProtectError("VERIFY_FAILED");
            }
        };
        await verify(parityParts);
        const indexBytes = await encodeIndex(
            {
                uuid: jobId,
                k,
                m,
                shardSize,
                shards: shards.map((shard, i) => ({
                    ...shard,
                    id: i < k ? startedParts[i].id : parityParts[i - k].id,
                })),
            },
            key,
        );
        abort(signal);
        const hash = await indexHash(indexBytes);
        const hashes = [];
        for (let offset = 0; offset < indexBytes.length; offset += PART)
            hashes.push(
                await hashPart(indexBytes.subarray(offset, offset + PART)),
            );
        const expectedHash = await combineParts(hashes);
        abort(signal);
        const index = await store.uploadDocument({
            name: buildIndexName(jobId),
            mime: "application/octet-stream",
            caption: buildCaption("index", jobId),
            size: indexBytes.length,
            readPart: async (i) => indexBytes.slice(i * PART, (i + 1) * PART),
            signal,
            onProgress: (bytes) =>
                progress(bytes, m * shardSize + indexBytes.length),
        });
        sent = true;
        await journal.markIndexSent(jobId, { id: index.id, hash });
        abort(signal);
        if (
            index.partsHash !== expectedHash ||
            index.size !== indexBytes.length ||
            index.alg !== ALG
        ) {
            await abandon();
            throw new ProtectError("UPLOAD_MISMATCH");
        }
        await verify([{ id: index.id, size: indexBytes.length }]);
        const parity = {
            v: 1,
            alg: "rs256-cauchy",
            k,
            m,
            partSize: PART,
            shardSize,
            uuid: jobId,
            createdAt: Date.now(),
            parts: parityParts,
            indexId: index.id,
            indexHash: hash,
        };
        if (!validateParity(parity).ok) {
            await abandon();
            throw new ProtectError("SHAPE");
        }
        abort(signal);
        let recordIds;
        try {
            recordIds = await commit.commitParity({
                recordId,
                startedParts,
                parity,
            });
        } catch (error) {
            if (error?.name !== "CommitError") throw error;
            if (error.code === "PARTIAL") {
                committed = true;
                await journal.markCommitted(jobId, {
                    recordUpdatedAt: record.updatedAt,
                    swaps: [],
                    startedParts,
                    parity,
                });
            } else await abandon();
            const failure = new ProtectError("COMMIT_FAILED");
            failure.cause = error.code;
            failure.written = error.written;
            throw failure;
        }
        committed = true;
        backfillReadbackHashes({
            update,
            getSnapshot,
            startedParts,
            shards,
            dataHashSource: pass.dataHashSource,
        });
        await journal.markCommitted(jobId, {
            recordUpdatedAt: record.updatedAt,
            swaps: [],
            startedParts,
            parity,
        });
        onProgress?.(1);
        return { parity, recordIds };
    } catch (error) {
        if (
            (signal?.aborted ||
                error?.name === "AbortError" ||
                error?.code === "ABORTED" ||
                error?.maybeSent) &&
            started &&
            !committed &&
            (sent || error?.maybeSent)
        )
            await abandon();
        if (signal?.aborted || error?.code === "ABORTED")
            abort(signal?.aborted ? signal : { aborted: true });
        throw error;
    } finally {
        await pass?.discard();
    }
}

export async function reconcileProtectJobs({ journal, getSnapshot, commit }) {
    const results = [];
    for (const job of await journal.listOpen()) {
        if (job.kind !== "protect") continue;
        const records = getSnapshot().records.filter(live);
        let state = job.state;
        if (state === "committed-unconfirmed") {
            const sharing = records.filter((r) =>
                sameParts(r, job.startedParts),
            );
            const missing = sharing.filter((r) => !validateParity(r.parity).ok);
            if (!sharing.length) {
                await journal.abandon(job.jobId);
                state = "abandoned-conflict";
            } else {
                if (missing.length) {
                    const written = await commit.commitParity({
                        recordId: missing[0].id,
                        startedParts: job.startedParts,
                        parity: job.parity,
                    });
                    if (written.length) state = "reapplied";
                    else {
                        await journal.abandon(job.jobId);
                        state = "abandoned-noop";
                    }
                } else if (!sharing.some((r) => r.parity.uuid === job.uuid)) {
                    await journal.abandon(job.jobId);
                    state = "superseded";
                } else {
                    await journal.confirm(job.jobId);
                    state = "confirmed";
                }
            }
        } else if (
            state === "started" &&
            job.indexId &&
            job.sent.filter((s) => s.kind === "parity").length === job.m
        ) {
            const record = records.find(
                (r) =>
                    validateParity(r.parity).ok &&
                    r.parity.uuid === job.uuid &&
                    r.parity.indexId === job.indexId &&
                    r.parity.parts.every((p, i) =>
                        job.sent.some(
                            (s) =>
                                s.kind === "parity" &&
                                s.ordinal === i &&
                                s.id === p.id,
                        ),
                    ),
            );
            if (record) {
                await journal.markCommitted(job.jobId, {
                    recordUpdatedAt: record.updatedAt,
                    swaps: [],
                    startedParts: record.parts.map(({ id, size }) => ({
                        id,
                        size,
                    })),
                    parity: record.parity,
                });
                state = "committed";
            }
        }
        const ids = [...job.sent.map((item) => item.id), ...(job.indexId ? [job.indexId] : [])];
        const referenced = (state.startsWith("abandoned-") || state === "superseded") &&
            unreferencedOrphans(ids, getSnapshot()).length < ids.length;
        results.push({ jobId: job.jobId, state, ...(referenced ? { referenced: true } : {}) });
    }
    return results;
}
