import { createFolder, getSnapshot } from "../drive";
import { checkDuplicates } from "../dedupe";
import { createHashIndex } from "../hashIndex";
import { uploadScope } from "../uploadLog";
import { enqueueTrackedUpload } from "../../utils/uploadQueue";
import { fetchArchiveSource } from "./archiveSource";
import { createArchiveStaging } from "./staging";
import { createZipReader } from "./zipReader";
import { planArchiveEntries } from "./extractPlan";
import { validBasename } from "../duplicateDecisions";

const defaults = {
    findDuplicates: (file, { signal }) =>
        checkDuplicates([file], {
            index: createHashIndex({ getSnapshot, getScope: uploadScope }),
            signal,
        }).then(([result]) => result),
    fetchSource: fetchArchiveSource,
    createReader: createZipReader,
    createStaging: createArchiveStaging,
    createFolder,
    enqueueTracked: enqueueTrackedUpload,
    scope: uploadScope,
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

// Returns { stored, failed, rejected, cancelled, folderId }.
// Stops at the first cancellation or account change; other upload failures are counted.
export async function extractArchive(
    record,
    { password, signal, onProgress, onDuplicate, deps } = {},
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
    const source = await d.fetchSource(record, { signal, assertCurrent });
    let staging;
    const result = {
        stored: 0,
        failed: 0,
        skippedDuplicates: 0,
        rejected: 0,
        cancelled: false,
        folderId: null,
    };
    try {
        onProgress?.({ phase: "read" });
        const reader = d.createReader(source.blob);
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
                ? await d.findDuplicates(staged, { signal })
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
        return result;
    } finally {
        const errors = [];
        for (const close of [() => staging?.dispose(), () => source.dispose()])
            try {
                await close();
            } catch (error) {
                errors.push(error);
            }
        if (errors.length) result.cleanupError = errors[0];
    }
}
