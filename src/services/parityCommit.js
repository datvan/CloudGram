import { messagesOf } from "../utils/splitPlan.js";
import { validateParity } from "../utils/recoveryIds.js";

export class CommitError extends Error {
    constructor(code, written = [], intended = []) {
        super(code);
        this.name = "CommitError";
        this.code = code;
        this.written = written;
        this.intended = intended;
    }
}

const options = { preserveModifiedAt: true, preserveContentHash: true };
const sameIds = (a, b) =>
    a.length === b.length && a.every((id, i) => id === b[i]);
const sameParts = (record, parts) =>
    Array.isArray(parts) &&
    Array.isArray(record?.parts) &&
    record.parts.length === parts.length &&
    record.parts.every(
        (part, i) => part.id === parts[i]?.id && part.size === parts[i]?.size,
    );
const liveFile = (record) => record?.type === "file" && !record.deleted;

export function createParityCommit({ getSnapshot, getRecord, update }) {
    const sharingRecords = (record) => {
        const ids = messagesOf(record);
        return getSnapshot().records.filter(
            (other) => liveFile(other) && sameIds(messagesOf(other), ids),
        );
    };
    const write = (changes) => {
        const written = [];
        for (const [id, fields] of changes) {
            try {
                if (!update(id, fields, options))
                    throw new Error("Record missing");
                written.push(id);
            } catch {
                throw new CommitError(
                    "PARTIAL",
                    written,
                    changes.map(([id]) => id),
                );
            }
        }
        return written;
    };
    const commitParity = ({ recordId, startedParts, parity }) => {
        const record = getRecord(recordId);
        if (!liveFile(record) || !sameParts(record, startedParts))
            throw new CommitError("CHANGED");
        if (validateParity(record.parity).ok) throw new CommitError("ALREADY");
        if (!validateParity(parity).ok) throw new CommitError("SHAPE");
        const records = sharingRecords(record).filter(
            (r) => sameParts(r, startedParts) && !validateParity(r.parity).ok,
        );
        return write(records.map((r) => [r.id, { parity }]));
    };
    const hasMetadata = (swap) =>
        Number.isFinite(swap.size) && typeof swap.partsHash === "string" &&
        Object.hasOwn(swap, "enc");
    const matchesPart = (part, swap) =>
        part.id === swap.oldId &&
        (!Object.hasOwn(swap, "size") || part.size === swap.size) &&
        (!(Object.hasOwn(swap, "size") || Object.hasOwn(swap, "enc")) || (part.enc ?? null) === (swap.enc ?? null)) &&
        (!Object.hasOwn(swap, "partsHash") || part.partsHash === swap.partsHash);
    const matchesSwap = (r, swap) =>
        swap.kind === "data"
            ? r.parts?.some((p) => matchesPart(p, swap))
            : validateParity(r.parity).ok &&
              (swap.kind === "index"
                  ? r.parity.indexId === swap.oldId
                  : swap.kind === "parity" &&
                    r.parity.parts.some((p) => p.id === swap.oldId));
    const affectedRecords = (swap) =>
        getSnapshot()
            .records.filter((r) => liveFile(r) && matchesSwap(r, swap) &&
                (swap.kind !== "data" || hasMetadata(swap) || r.id === swap.recordId))
            .map((r) => r.id);
    const duplicateId = (r, swap) => {
        const data = (r.parts ?? []).filter((p) => p.id === swap.oldId).length;
        const parity = (r.parity?.parts ?? []).filter((p) => p.id === swap.oldId).length;
        return data > 0 && data + parity > 1;
    };
    const skipped = (r, swaps, mainId) => r.id !== mainId && swaps.some((s) =>
        duplicateId(r, s) || (s.kind === "data" && r.parts?.some((p) => p.id === s.oldId) &&
        (!hasMetadata(s) || !r.parts.some((p) => matchesPart(p, s)))),
    );
    const addressSwaps = (swaps, mainId) => {
        const excluded = new Set(getSnapshot().records.filter((r) => skipped(r, swaps, mainId)).map((r) => r.id));
        return swaps.map((s) => {
            const fileIds = affectedRecords({ ...s, recordId: mainId }).filter((id) => !excluded.has(id));
            const fileIdRecords = s.kind === "data" ? getSnapshot().records.filter((r) =>
                fileIds.includes(r.id) && r.parts?.length > 1 && r.parts[0]?.id === s.oldId && r.file_id === s.oldId,
            ).map((r) => r.id) : [];
            return { ...s, fileIds, fileIdRecords };
        });
    };
    const changesFor = (records, swaps, mainId) => {
        const changes = [];
        for (const r of records) {
            if (skipped(r, swaps, mainId)) continue;
            const parts = r.parts?.map((p) => ({ ...p })) ?? [];
            const validParity = validateParity(r.parity).ok;
            const parity = validParity
                ? {
                      ...r.parity,
                      parts: r.parity.parts.map((p) => ({ ...p })),
                  }
                : null;
            const retired = [];
            let file_id = r.file_id;
            for (const swap of swaps) {
                if (swap.fileIds && !swap.fileIds.includes(r.id)) continue;
                if (swap.kind === "data" && !hasMetadata(swap) &&
                    !(swap.fileIds?.includes(r.id) || r.id === mainId)) continue;
                if (swap.kind === "index" && parity?.indexId === swap.oldId) {
                    parity.indexId = swap.newId;
                    parity.indexHash = swap.newHash;
                    retired.push(swap.oldId);
                } else if (
                    swap.kind === "data" ||
                    (swap.kind === "parity" && parity)
                ) {
                    const targets = swap.kind === "data" ? parts : parity.parts;
                    let matched = false;
                    for (const part of targets)
                        if (
                            swap.kind === "data"
                                ? matchesPart(part, swap)
                                : part.id === swap.oldId
                        ) {
                            part.id = swap.newId;
                            matched = true;
                        }
                    if (matched) retired.push(swap.oldId);
                    if (swap.kind === "data" && matched && parts.length > 1 &&
                        r.parts[0]?.id === swap.oldId && file_id === swap.oldId)
                        file_id = swap.newId;
                    if (swap.kind === "data" && (swap.fileIdRecords?.includes(r.id) ||
                        (!swap.fileIdRecords && r.parts?.length > 1)) &&
                        parts[0]?.id === swap.newId && file_id === swap.oldId) {
                        file_id = swap.newId;
                        if (!matched) retired.push(swap.oldId);
                    }
                }
            }
            if (!retired.length) continue;
            if (parity)
                parity.retired = [
                    ...new Set([...(parity.retired ?? []), ...retired]),
                ];
            changes.push([r.id, { parts, ...(parity ? { parity } : {}), ...(file_id !== r.file_id ? { file_id } : {}) }]);
        }
        return changes;
    };
    const commitSwaps = ({ recordId, startedParts, swaps }) => {
        const record = getRecord(recordId);
        if (!liveFile(record) || !sameParts(record, startedParts))
            throw new CommitError("CHANGED");
        const r = record;
        if (
            !sameParts(r, startedParts) ||
            !validateParity(r.parity).ok ||
            swaps.some((swap) => {
                if (swap.fileIds && !swap.fileIds.includes(recordId)) return true;
                if (duplicateId(r, swap)) return true;
                if (swap.kind === "index")
                    return r.parity.indexId !== swap.oldId;
                const parts =
                    swap.kind === "data"
                        ? r.parts
                        : swap.kind === "parity"
                          ? r.parity?.parts
                          : null;
                return (
                    !Number.isInteger(swap.ordinal) ||
                    swap.ordinal < 0 ||
                    parts?.[swap.ordinal]?.id !== swap.oldId ||
                    (swap.kind === "data" && !matchesPart(parts[swap.ordinal], swap))
                );
            })
        )
            throw new CommitError("CHANGED");
        const changes = changesFor(
            getSnapshot().records.filter(liveFile),
            swaps,
            recordId,
        );
        return write(changes);
    };
    const reconcile = ({ job, snapshot }) => {
        const records = snapshot.records.filter(liveFile);
        const swaps = job.swaps ?? [];
        const affected = new Set(swaps.flatMap((s) => s.fileIds ?? []));
        const normalize = (record) => ({
            parts: record.parts?.map((part) => ({
                id:
                    swaps.find(
                        (s) =>
                            s.newId === part.id &&
                            s.fileIds?.includes(record.id),
                    )?.oldId ?? part.id,
                size: part.size,
            })),
        });
        const baseline = job.startedParts;
        const conflicts = [];
        const stale = [];
        for (const id of affected) {
            const r = records.find((item) => item.id === id);
            const relevant = swaps.filter((s) => s.fileIds?.includes(id));
            if (!r) {
                conflicts.push(id);
                continue;
            }
            if (skipped(r, swaps, job.fileId)) continue;
            if (relevant.some((s) => duplicateId(r, s))) {
                conflicts.push(id);
                continue;
            }
            if (relevant.some((s) => s.kind === "data" &&
                r.parts?.some((p) => p.id === s.oldId) &&
                !r.parts.some((p) => matchesPart(p, s)))) {
                conflicts.push(id);
                continue;
            }
            if (relevant.some((s) => s.fileIdRecords?.includes(id) &&
                r.file_id !== s.oldId && r.file_id !== s.newId)) {
                conflicts.push(id);
                continue;
            }
            const owned = [
                ...messagesOf(r),
                ...(r.parity?.parts ?? []).map((p) => p.id),
                ...(r.parity?.indexId != null ? [r.parity.indexId] : []),
            ];
            if (
                relevant.some(
                    (s) => !owned.includes(s.newId) && !owned.includes(s.oldId),
                )
            )
                conflicts.push(id);
            else if (relevant.some((s) => !owned.includes(s.newId) ||
                ((s.fileIdRecords?.includes(id) || (!s.fileIdRecords && s.kind === "data" &&
                    r.parts?.length > 1 && r.parts[0]?.id === s.newId && r.file_id === s.oldId)) && r.file_id !== s.newId))) {
                if (
                    (!job.fileId || r.id === job.fileId) &&
                    (!baseline || !sameParts(normalize(r), baseline))
                )
                    conflicts.push(id);
                else stale.push(id);
            }
        }
        if (conflicts.length)
            return { state: "conflict", recordIds: conflicts };
        if (stale.length) return { state: "reapply", recordIds: stale };
        return { state: "confirmed" };
    };
    const reapply = ({ job, recordIds }) => {
        const snapshot = getSnapshot();
        const outcome = reconcile({ job, snapshot });
        if (outcome.state === "conflict") throw new CommitError("CHANGED");
        return write(changesFor(snapshot.records.filter(
            (r) => liveFile(r) && recordIds.includes(r.id),
        ), job.swaps, job.fileId));
    };
    return {
        sharingRecords,
        affectedRecords,
        addressSwaps,
        commitParity,
        commitSwaps,
        reconcile,
        reapply,
    };
}
