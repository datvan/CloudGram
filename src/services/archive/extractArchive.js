import { createFolder, getSnapshot, getRecord, update, flush } from "../drive";
import { checkDuplicates } from "../dedupe";
import { createHashIndex } from "../hashIndex";
import { uploadScope } from "../uploadLog";
import { accountName } from "../account";
import { enqueueTrackedUpload } from "../../utils/uploadQueue";
import { fetchArchiveSource } from "./archiveSource";
import { createArchiveStaging } from "./staging";
import { createZipReader } from "./zipReader";
import { planArchiveEntries } from "./extractPlan";
import { validBasename } from "../duplicateDecisions";

const defaults = {
    findDuplicates: (file, { signal, index }) =>
        checkDuplicates([file], {
            index,
            signal,
        }).then(([result]) => result),
    fetchSource: fetchArchiveSource,
    createReader: createZipReader,
    createStaging: createArchiveStaging,
    createFolder,
    enqueueTracked: enqueueTrackedUpload,
    scope: uploadScope,
    getRecord,
    // Unlike bulk drive.trash, do not cascade to converted copies of this ZIP.
    trash: ([id]) => update(id, { trashedAt: Date.now() }),
    update,
    flush,
    markTrashPending: () => {
        const owner = accountName();
        if (!owner) throw new Error("archive_account_missing");
        const key = `cloudgram:archive-trash-pending:${owner}`;
        const alreadyPending = sessionStorage.getItem(key) === "1";
        sessionStorage.setItem(key, "1");
        if (sessionStorage.getItem(key) !== "1")
            throw new Error("archive_pending_not_saved");
        return () => {
            if (!alreadyPending) sessionStorage.removeItem(key);
        };
    },
    siblings: (parent) =>
        (getSnapshot().records ?? []).filter(
            (r) => (r.parent ?? null) === (parent ?? null) && !r.trashedAt,
        ),
};

const fold = (name) => name.normalize("NFC").toLowerCase();

export function archiveFolderName(fileName, taken) {
    const base =
        fileName
            .replace(/\.zip$/i, "")
            .trim()
            .replace(/[\\/]/g, "_") || "Giải nén";
    const used = new Set(taken.map(fold));
    let name = base;
    for (let n = 2; used.has(fold(name)); n++) name = `${base} (${n})`;
    return name;
}

// Cleanup and output persistence finish before the optional, reversible source trash.
export async function extractArchive(
    record,
    {
        password,
        signal,
        onProgress,
        onDuplicate,
        trashOriginal = false,
        deps,
    } = {},
) {
    const d = { ...defaults, ...deps };
    const scope = d.scope();
    const assertCurrent = () => {
        signal?.throwIfAborted();
        if (!scope || d.scope() !== scope)
            throw Object.assign(new Error("archive_scope_changed"), {
                code: "archive_scope_changed",
            });
    };
    assertCurrent();
    const original = JSON.stringify(record);
    const sourceUnchanged = () => {
        const current = d.getRecord(record.id);
        return (
            current &&
            !current.deleted &&
            !current.trashedAt &&
            JSON.stringify(current) === original
        );
    };
    const source = await d.fetchSource(record, { signal, assertCurrent });
    let reader;
    const duplicateIndex = onDuplicate
        ? createHashIndex({ getSnapshot, getScope: d.scope })
        : null;
    let staging;
    const skipped = [];
    const liveMatch = ({ id, size, sha256, file_id, parts }) => {
        const current = d.getRecord(id);
        if (
            !current ||
            current.type !== "file" ||
            current.file_id == null ||
            current.size !== size ||
            current.hashedSize !== size ||
            current.sha256 !== sha256 ||
            current.file_id !== file_id ||
            JSON.stringify(current.parts) !== JSON.stringify(parts)
        )
            return false;
        const seen = new Set();
        let node = current;
        while (node) {
            if (node.deleted || node.trashedAt || seen.has(node.id))
                return false;
            seen.add(node.id);
            if (node.parent == null) return true;
            node = d.getRecord(node.parent);
        }
        return false;
    };
    const result = {
        stored: 0,
        failed: 0,
        skippedDuplicates: 0,
        rejected: 0,
        cancelled: false,
        folderId: null,
        sourceTrashed: false,
        sourceRetainedReason: trashOriginal ? "incomplete" : "not-requested",
    };
    try {
        onProgress?.({ phase: "read" });
        reader = d.createReader(source.blob);
        const entries = await reader.list({ password, signal });
        if (!password && entries.some((entry) => entry.encrypted))
            throw Object.assign(new Error("zip_password"), {
                code: "zip_password",
            });
        assertCurrent();
        const plan = planArchiveEntries(entries);
        result.rejected = plan.outcomes.filter(
            (o) => o.status === "rejected",
        ).length;
        if (!plan.files.length && !plan.folders.length)
            throw Object.assign(new Error("archive_empty"), {
                code: "archive_empty",
            });
        const totalFiles = plan.files.length;
        const largest = plan.files.reduce((m, f) => Math.max(m, f.size), 0);
        staging = await d.createStaging({
            requiredBytes: largest,
            signal,
        });

        const rootName = archiveFolderName(
            record.name,
            d.siblings(record.parent).map((r) => r.name),
        );
        const real = new Map();
        const nodes = new Map(plan.folders.map((f) => [f.id, f]));
        const ensure = (nodeId) => {
            assertCurrent();
            if (nodeId === null) {
                if (!real.has(null)) {
                    const root = d.createFolder(
                        rootName,
                        record.parent ?? null,
                    );
                    result.folderId = root.id;
                    real.set(null, root.id);
                }
                return real.get(null);
            }
            if (!real.has(nodeId)) {
                const node = nodes.get(nodeId);
                real.set(
                    nodeId,
                    d.createFolder(node.name, ensure(node.parentId)).id,
                );
            }
            return real.get(nodeId);
        };

        let index = 0;
        let duplicateAction;
        const batchHashes = new Map();
        for (const file of plan.files) {
            assertCurrent();
            onProgress?.({
                phase: "extract",
                name: file.name,
                index,
                total: totalFiles,
            });
            await staging.write(
                file.entryId,
                reader.extract(file.entryId, { password, signal }),
                { expectedBytes: file.size },
            );
            assertCurrent();
            const staged = await staging.getFile(file.entryId);
            const checked = onDuplicate
                ? await d.findDuplicates(staged, {
                      signal,
                      index: duplicateIndex,
                  })
                : null;
            const matches =
                checked?.status === "confirmed" ? [...checked.matches] : [];
            if (checked) {
                const key = `${file.size}:${checked.sha256}`;
                const previous = batchHashes.get(key);
                if (previous) matches.push(previous);
                else batchHashes.set(key, { name: file.name });
            }
            assertCurrent();
            let name = file.name;
            if (matches.length) {
                const answer = duplicateAction
                    ? { action: duplicateAction }
                    : await onDuplicate({ name, size: file.size, matches });
                assertCurrent();
                const action =
                    typeof answer === "string" ? answer : answer?.action;
                if (answer?.applyAll && ["skip", "keep"].includes(action))
                    duplicateAction = action;
                if (action === "cancel") {
                    result.cancelled = true;
                    break;
                }
                if (action === "rename") {
                    if (!validBasename(answer.name))
                        throw new Error("Invalid basename");
                    name = answer.name.trim();
                }
                if (action === "skip") {
                    skipped.push(
                        matches
                            .filter(
                                (match) => match.id && match.id !== record.id,
                            )
                            .map((match) => ({
                                id: match.id,
                                size: file.size,
                                sha256: checked.sha256,
                                file_id: match.file_id,
                                parts: match.parts,
                            })),
                    );
                    ensure(file.parentId);
                    await staging.remove(file.entryId);
                    result.skippedDuplicates++;
                    index++;
                    onProgress?.({ phase: "stored", index, total: totalFiles });
                    continue;
                }
            }
            assertCurrent();
            const upload = d.enqueueTracked({
                file: new File([staged], name, {
                    type: staged.type,
                    lastModified: staged.lastModified,
                }),
                name,
                parentID: ensure(file.parentId),
                asMedia: false,
            });
            const cancel = () => void upload.cancel();
            signal?.addEventListener("abort", cancel, { once: true });
            let outcome;
            try {
                outcome = await upload.completion;
            } finally {
                signal?.removeEventListener("abort", cancel);
            }
            await staging.remove(file.entryId);
            if (outcome === "stored") result.stored++;
            else if (outcome === "cancelled" || outcome === "scope-changed") {
                result.cancelled = true;
                break;
            } else result.failed++;
            index++;
            onProgress?.({ phase: "stored", index, total: totalFiles });
        }
        if (!result.cancelled)
            for (const folder of plan.folders) ensure(folder.id);
        // Do not decide about the original until all cleanup operations finish.
    } finally {
        const errors = [];
        for (const close of [
            () => reader?.close?.(),
            () => staging?.dispose(),
            () => source.dispose(),
        ])
            try {
                await close();
            } catch (error) {
                errors.push(error);
            }
        if (errors.length) result.cleanupError = errors[0];
    }
    if (!trashOriginal) return result;
    if (
        result.failed ||
        result.rejected ||
        result.cancelled ||
        result.cleanupError
    ) {
        result.sourceRetainedReason = result.cleanupError
            ? "cleanup-error"
            : result.cancelled
            ? "cancelled"
            : result.failed
            ? "failed"
            : "rejected";
        return result;
    }
    let changed = [];
    let clearPending;
    try {
        assertCurrent();
        await d.flush();
        assertCurrent();
        if (!sourceUnchanged()) throw new Error("archive_source_changed");
        if (skipped.some((matches) => !matches.some(liveMatch)))
            throw new Error("archive_duplicate_changed");
        clearPending = d.markTrashPending();
        onProgress?.({ phase: "finalizing" });
        assertCurrent();
        if (!sourceUnchanged()) throw new Error("archive_source_changed");
        if (skipped.some((matches) => !matches.some(liveMatch)))
            throw new Error("archive_duplicate_changed");
        const previous = d.getRecord(record.id);
        d.trash([record.id]);
        const after = d.getRecord(record.id);
        changed = [{ previous, after, snapshot: JSON.stringify(after) }];
        await d.flush();
        assertCurrent();
        if (skipped.some((matches) => !matches.some(liveMatch)))
            throw new Error("archive_duplicate_changed");
        if (
            !changed.some(({ after }) => after.id === record.id) ||
            changed.some(
                ({ after, snapshot }) =>
                    JSON.stringify(d.getRecord(after.id)) !== snapshot,
            )
        )
            throw new Error("archive_source_changed");
        result.sourceTrashed = true;
        result.sourceRetainedReason = null;
    } catch (error) {
        result.sourceTrashError = error;
        result.sourceRetainedReason = error.code ?? error.message;
        result.sourceTrashUncertain = changed.length > 0 && d.scope() !== scope;
        // Restore only our trash field, never a newer edit or another account's tree.
        if (d.scope() === scope) {
            for (const { previous, after } of changed) {
                const current = d.getRecord(after.id);
                if (current && current.trashedAt === after.trashedAt)
                    d.update(after.id, { trashedAt: previous.trashedAt });
                else result.sourceTrashUncertain = true;
            }
            if (changed.length) {
                try {
                    await d.flush();
                    if (d.scope() !== scope) result.sourceTrashUncertain = true;
                } catch (rollbackError) {
                    result.sourceTrashRollbackError = rollbackError;
                    result.sourceTrashUncertain = true;
                }
            }
        }
    }
    if (!result.sourceTrashUncertain) {
        try {
            clearPending?.();
        } catch {
            // A stale generic warning is safer than hiding a storage failure.
        }
    }
    return result;
}
