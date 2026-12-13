import { messagesOf } from "../utils/splitPlan.js";
import { validateParity } from "../utils/recoveryIds.js";

export class CommitError extends Error {
    constructor(code, written = []) {
        super(code);
        this.name = "CommitError";
        this.code = code;
        this.written = written;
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
                throw new CommitError("PARTIAL", written);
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
        const records = sharingRecords(record).filter((r) =>
            sameParts(r, startedParts),
        );
        return write(records.map((r) => [r.id, { parity }]));
    };
    const commitSwaps = ({ recordId, startedParts, swaps }) => {
        const record = getRecord(recordId);
        if (!liveFile(record) || !sameParts(record, startedParts))
            throw new CommitError("CHANGED");
        const records = sharingRecords(record);
        const changes = records.map((r) => {
            if (
                !sameParts(r, startedParts) ||
                !validateParity(r.parity).ok ||
                swaps.some((swap) => {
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
                        parts?.[swap.ordinal]?.id !== swap.oldId
                    );
                })
            )
                throw new CommitError("CHANGED");
            const parts = r.parts.map((p) => ({ ...p }));
            const parity = {
                ...r.parity,
                parts: r.parity.parts.map((p) => ({ ...p })),
            };
            for (const swap of swaps) {
                if (swap.kind === "index") {
                    parity.indexId = swap.newId;
                    parity.indexHash = swap.newHash;
                } else
                    (swap.kind === "data" ? parts : parity.parts)[
                        swap.ordinal
                    ].id = swap.newId;
            }
            parity.retired = [
                ...new Set([
                    ...(parity.retired ?? []),
                    ...swaps.map((s) => s.oldId),
                ]),
            ];
            return [r.id, { parts, parity }];
        });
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
            else if (relevant.some((s) => !owned.includes(s.newId))) {
                if (!baseline || !sameParts(normalize(r), baseline))
                    conflicts.push(id);
                else stale.push(id);
            }
        }
        if (conflicts.length)
            return { state: "conflict", recordIds: conflicts };
        if (stale.length) return { state: "reapply", recordIds: stale };
        return { state: "confirmed" };
    };
    return { sharingRecords, commitParity, commitSwaps, reconcile };
}
