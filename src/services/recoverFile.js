import { PART } from "./documentStore.js";
import { isEncrypted } from "./fileCrypto.js";
import { scanShards } from "./scanShards.js";
import { rebuildShards } from "./rebuildShards.js";
import { decodeIndex, encodeIndex, indexHash } from "./recoveryIndex.js";
import { ALG, combineParts, hashPart } from "../utils/sliceIntegrity.js";
import { pieceName } from "../utils/splitPlan.js";
import { unreferencedOrphans } from "../utils/orphans.js";
import {
    buildCaption,
    buildIndexName,
    buildParityName,
    validateParity,
} from "../utils/recoveryIds.js";

export class RecoverError extends Error {
    constructor(code) {
        super(code);
        this.name = "RecoverError";
        this.code = code;
    }
}

const abort = (signal) => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
};

const randomName = () =>
    `cg-${Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
        b.toString(16).padStart(2, "0"),
    ).join("")}.bin`;

export async function recoverFile({
    recordId,
    getRecord,
    store,
    coder,
    openSink,
    estimateFreeBytes,
    journal,
    commit,
    key,
    signal,
    onProgress,
    readAhead,
    scanOnly = false,
}) {
    const record = await getRecord(recordId);
    abort(signal);
    if (
        !validateParity(record?.parity).ok ||
        record.parts?.length !== record.parity.k
    )
        throw new RecoverError("NO_PARITY");
    const parity = record.parity;
    const startedParts = record.parts.map(({ id, size }) => ({ id, size }));
    let index = null;
    try {
        const [doc] = await store.getDocuments([parity.indexId]);
        abort(signal);
        if (doc && doc.id === parity.indexId) {
            const bytes = new Uint8Array(doc.size);
            for (let offset = 0; offset < doc.size; offset += PART) {
                const part = await store.readPart(doc.id, offset / PART, {
                    signal,
                });
                if (part.length !== Math.min(PART, doc.size - offset))
                    throw new Error("Short index");
                bytes.set(part, offset);
            }
            if ((await indexHash(bytes)) === parity.indexHash) {
                const decoded = await decodeIndex(bytes, key);
                if (
                    decoded.uuid === parity.uuid &&
                    decoded.k === parity.k &&
                    decoded.m === parity.m &&
                    decoded.shardSize === parity.shardSize
                )
                    index = decoded;
            }
        }
    } catch (error) {
        if (
            signal?.aborted ||
            error?.name === "AbortError" ||
            error?.code === "ABORTED"
        )
            throw new DOMException("Aborted", "AbortError");
    }
    abort(signal);
    const scan = await scanShards({
        record,
        store,
        index,
        signal,
        readAhead,
        onProgress: (v) => onProgress?.(v * 0.3),
    });
    if (scanOnly) return { scan };
    if (scan.verdict.unknown && scan.verdict.badShardCount === 0)
        throw new RecoverError("UNVERIFIED");
    if (scan.verdict.ok && index) throw new RecoverError("NOTHING_TO_DO");
    let result,
        started = false,
        sent = false,
        committed = false;
    const jobId = crypto.randomUUID();
    const abandon = async () => {
        if (started && !committed) {
            await journal.abandon(jobId);
            started = false;
        }
    };
    try {
        if (scan.verdict.ok) {
            const entries = [...record.parts, ...parity.parts];
            const shards = [];
            for (let i = 0; i < entries.length; i++) {
                const shard = scan.shards[i];
                const partHashes = [];
                for (
                    let offset = 0;
                    offset < shard.expectedSize;
                    offset += PART
                ) {
                    abort(signal);
                    let bytes;
                    try {
                        bytes = await store.readPart(shard.id, offset / PART, {
                            signal,
                        });
                    } catch (error) {
                        abort(signal);
                        if (
                            error?.name === "AbortError" ||
                            error?.code === "ABORTED"
                        )
                            throw error;
                        throw new RecoverError("SOURCE_DAMAGED");
                    }
                    if (
                        bytes.length !==
                        Math.min(PART, shard.expectedSize - offset)
                    )
                        throw new RecoverError("SOURCE_DAMAGED");
                    partHashes.push(await hashPart(bytes));
                }
                if (!shard.expectedSize)
                    partHashes.push(await hashPart(new Uint8Array()));
                const partsHash = await combineParts(partHashes);
                if (!entries[i].partsHash || partsHash !== entries[i].partsHash)
                    throw new RecoverError("SOURCE_DAMAGED");
                shards.push({
                    kind: shard.kind,
                    ordinal: shard.ordinal,
                    partsHash,
                    alg: ALG,
                    partHashes,
                });
            }
            result = { rebuilt: [], shards };
        } else
            result = await rebuildShards({
                record,
                store,
                coder,
                openSink,
                scan,
                index,
                signal,
                estimateFreeBytes,
                readAhead,
                onProgress: (v) => onProgress?.(0.3 + v * 0.4),
            });
        abort(signal);
        await journal.startJob({
            jobId,
            fileId: record.id,
            kind: "recover",
            uuid: parity.uuid,
            k: parity.k,
            m: parity.m,
            plannedShards: commit.addressSwaps(
                [
                    ...result.rebuilt.map(
                        ({ kind, ordinal, expectedSize }) => ({
                            kind,
                            ordinal,
                            size: expectedSize,
                            oldId: (kind === "data"
                                ? record.parts
                                : parity.parts)[ordinal].id,
                            startedParts,
                            ...(kind === "data"
                                ? {
                                      size: record.parts[ordinal].size,
                                      enc: record.parts[ordinal].enc ?? null,
                                      partsHash:
                                          record.parts[ordinal].partsHash,
                                  }
                                : {}),
                            fileIds: commit.affectedRecords({
                                kind,
                                recordId,
                                ...(kind === "data"
                                    ? {
                                          size: record.parts[ordinal].size,
                                          enc:
                                              record.parts[ordinal].enc ?? null,
                                          partsHash:
                                              record.parts[ordinal].partsHash,
                                      }
                                    : {}),
                                oldId: (kind === "data"
                                    ? record.parts
                                    : parity.parts)[ordinal].id,
                            }),
                        }),
                    ),
                    ...(!index
                        ? [
                              {
                                  kind: "index",
                                  ordinal: 0,
                                  oldId: parity.indexId,
                                  startedParts,
                                  fileIds: commit.affectedRecords({
                                      kind: "index",
                                      oldId: parity.indexId,
                                  }),
                              },
                          ]
                        : []),
                ],
                recordId,
            ),
        });
        started = true;
        const swaps = [],
            uploaded = [];
        for (const shard of result.rebuilt) {
            abort(signal);
            const oldId = (shard.kind === "data" ? record.parts : parity.parts)[
                shard.ordinal
            ].id;
            const [old] = await store.getDocuments([oldId]);
            abort(signal);
            const uploadedShard = await store.uploadDocument({
                name:
                    old?.name ??
                    (shard.kind === "parity"
                        ? buildParityName(parity.uuid, shard.ordinal + 1)
                        : record.parts[shard.ordinal].enc || isEncrypted(record)
                          ? randomName()
                          : pieceName(record.name, shard.ordinal)),
                mime: "application/octet-stream",
                caption:
                    old?.caption ??
                    (shard.kind === "parity"
                        ? buildCaption("parity", parity.uuid)
                        : ""),
                size: shard.expectedSize,
                readPart: (i) => shard.file.readPart(i),
                signal,
                onProgress: () => onProgress?.(0.7),
            });
            sent = true;
            await journal.markSent(jobId, {
                kind: shard.kind,
                ordinal: shard.ordinal,
                ...uploadedShard,
            });
            abort(signal);
            if (
                uploadedShard.partsHash !== shard.partsHash ||
                uploadedShard.size !== shard.expectedSize ||
                uploadedShard.alg !== shard.alg
            ) {
                await abandon();
                throw new RecoverError("UPLOAD_MISMATCH");
            }
            swaps.push({
                kind: shard.kind,
                ordinal: shard.ordinal,
                oldId,
                newId: uploadedShard.id,
                ...(shard.kind === "data"
                    ? {
                          size: record.parts[shard.ordinal].size,
                          enc: record.parts[shard.ordinal].enc ?? null,
                          partsHash: record.parts[shard.ordinal].partsHash,
                      }
                    : {}),
            });
            uploaded.push(uploadedShard);
        }
        if (!index) {
            const entries = [...record.parts, ...parity.parts];
            const shards = result.shards.map((s, i) => ({
                ...s,
                id:
                    swaps.find(
                        (x) => x.kind === s.kind && x.ordinal === s.ordinal,
                    )?.newId ?? entries[i].id,
                size: scan.shards[i].expectedSize,
            }));
            const bytes = await encodeIndex(
                {
                    uuid: parity.uuid,
                    k: parity.k,
                    m: parity.m,
                    shardSize: parity.shardSize,
                    shards,
                },
                key,
            );
            const hash = await indexHash(bytes);
            const hashes = [];
            for (let offset = 0; offset < bytes.length; offset += PART)
                hashes.push(
                    await hashPart(bytes.subarray(offset, offset + PART)),
                );
            const expected = await combineParts(hashes);
            abort(signal);
            const doc = await store.uploadDocument({
                name: buildIndexName(parity.uuid),
                mime: "application/octet-stream",
                caption: buildCaption("index", parity.uuid),
                size: bytes.length,
                readPart: async (i) => bytes.slice(i * PART, (i + 1) * PART),
                signal,
            });
            sent = true;
            await journal.markIndexSent(jobId, { id: doc.id, hash });
            abort(signal);
            if (
                doc.partsHash !== expected ||
                doc.size !== bytes.length ||
                doc.alg !== ALG
            ) {
                await abandon();
                throw new RecoverError("UPLOAD_MISMATCH");
            }
            uploaded.push(doc);
            swaps.push({
                kind: "index",
                oldId: parity.indexId,
                newId: doc.id,
                newHash: hash,
            });
        }
        const docs = await store.getDocuments(uploaded.map((p) => p.id));
        abort(signal);
        if (
            uploaded.some(
                (p, i) =>
                    !docs[i] || docs[i].id !== p.id || docs[i].size !== p.size,
            )
        ) {
            await abandon();
            throw new RecoverError("VERIFY_FAILED");
        }
        let recordIds;
        const intendedSwaps = commit.addressSwaps(swaps, recordId);
        try {
            recordIds = await commit.commitSwaps({
                recordId,
                startedParts,
                swaps: intendedSwaps,
            });
        } catch (error) {
            if (error?.name !== "CommitError") throw error;
            if (error.code === "PARTIAL") {
                committed = true;
                await journal.markCommitted(jobId, {
                    recordUpdatedAt: record.updatedAt,
                    swaps: intendedSwaps.map((s) => ({
                        ...s,
                        fileIds: s.fileIds.filter((id) =>
                            error.intended.includes(id),
                        ),
                    })),
                    startedParts,
                });
            } else await abandon();
            const failure = new RecoverError("COMMIT_FAILED");
            failure.cause = error.code;
            failure.written = error.written;
            throw failure;
        }
        committed = true;
        await journal.markCommitted(jobId, {
            recordUpdatedAt: record.updatedAt,
            swaps: intendedSwaps,
            startedParts,
        });
        onProgress?.(1);
        return { scan, swaps, recordIds, indexRebuilt: !index };
    } catch (error) {
        if (
            (signal?.aborted ||
                error?.name === "AbortError" ||
                error?.code === "ABORTED" ||
                error?.maybeSent) &&
            (sent || error?.maybeSent)
        )
            await abandon();
        if (signal?.aborted || error?.code === "ABORTED")
            throw new DOMException("Aborted", "AbortError");
        throw error;
    } finally {
        await Promise.allSettled(
            (result?.rebuilt ?? []).map((s) => s.discard()),
        );
    }
}

export async function reconcileRecoverJobs({ journal, getSnapshot, commit }) {
    const results = [];
    for (let job of await journal.listOpen()) {
        if (job.kind !== "recover") continue;
        if (job.state === "started" && job.plannedShards?.length) {
            const plan = job.plannedShards;
            const swaps = plan.map((p) => {
                const sent =
                    p.kind === "index"
                        ? { id: job.indexId }
                        : job.sent.find(
                              (s) =>
                                  s.kind === p.kind && s.ordinal === p.ordinal,
                          );
                return {
                    kind: p.kind,
                    ordinal: p.ordinal,
                    oldId: p.oldId,
                    newId: sent?.id,
                    ...(p.kind === "index" ? { newHash: job.indexHash } : {}),
                    ...(p.kind === "data" && "size" in p
                        ? {
                              size: p.size,
                              enc: p.enc,
                              partsHash: p.partsHash,
                          }
                        : {}),
                    fileIds: p.fileIds,
                    fileIdRecords: p.fileIdRecords,
                };
            });
            const current = commit.addressSwaps(swaps, job.fileId);
            const appliedRecords = commit.addressSwaps(
                swaps.map((s) => ({ ...s, oldId: s.newId })),
                job.fileId,
            );
            for (let i = 0; i < swaps.length; i++) {
                if (!Array.isArray(swaps[i].fileIds)) continue;
                swaps[i].fileIds = [
                    ...new Set([
                        ...swaps[i].fileIds,
                        ...current[i].fileIds,
                        ...appliedRecords[i].fileIds,
                    ]),
                ];
            }
            const snapshot = await getSnapshot();
            for (let i = 0; i < swaps.length; i++) {
                const s = swaps[i];
                if (s.kind !== "data" || !Array.isArray(s.fileIds)) continue;
                s.fileIdRecords = [...new Set([
                    ...(s.fileIdRecords ?? []), ...current[i].fileIdRecords,
                    ...appliedRecords[i].fileIdRecords,
                    ...snapshot.records.filter((r) => s.fileIds.includes(r.id) && r.parts?.length > 1 &&
                        r.parts[0]?.id === s.newId && r.file_id === s.oldId).map((r) => r.id),
                ])];
            }
            const applied =
                swaps.every(
                    (s) => s.newId && s.oldId && Array.isArray(s.fileIds),
                ) &&
                snapshot.records.some(
                    (r) =>
                        r.id === job.fileId &&
                        swaps.every((s) =>
                            s.kind === "index"
                                ? r.parity?.indexId === s.newId
                                : (s.kind === "data"
                                      ? r.parts
                                      : r.parity?.parts)?.[s.ordinal]?.id ===
                                  s.newId,
                        ),
                );
            if (applied && Array.isArray(plan[0].startedParts)) {
                await journal.markCommitted(job.jobId, {
                    swaps,
                    startedParts: plan[0].startedParts,
                });
                results.push({ jobId: job.jobId, state: "committed" });
                continue;
            }
        }
        if (job.state !== "committed-unconfirmed") continue;
        const outcome = await commit.reconcile({
            job,
            snapshot: await getSnapshot(),
        });
        let state = outcome.state;
        if (state === "confirmed") await journal.confirm(job.jobId);
        else if (state === "conflict") {
            await journal.abandon(job.jobId);
            state = "abandoned-conflict";
        } else if (state === "reapply") {
            let written;
            try {
                written = await commit.reapply({
                    job,
                    recordIds: outcome.recordIds,
                });
            } catch (error) {
                if (error?.code !== "CHANGED") throw error;
                await journal.abandon(job.jobId);
                state = "abandoned-conflict";
            }
            if (written?.length) state = "reapplied";
            else if (state !== "abandoned-conflict") {
                await journal.abandon(job.jobId);
                state = "abandoned-noop";
            }
        }
        const ids = [
            ...job.sent.map((item) => item.id),
            ...(job.indexId ? [job.indexId] : []),
        ];
        const referenced =
            state.startsWith("abandoned-") &&
            unreferencedOrphans(ids, await getSnapshot()).length < ids.length;
        results.push({
            jobId: job.jobId,
            state,
            ...(referenced ? { referenced: true } : {}),
        });
    }
    return results;
}
