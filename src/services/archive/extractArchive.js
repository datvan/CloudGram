import { createFolder, getSnapshot, getRecord, update, flush } from "../drive";
import { checkDuplicates } from "../dedupe";
import { createHashIndex } from "../hashIndex";
import { uploadScope, uploadScopeSignal } from "../uploadLog";
import { accountName } from "../account";
import { enqueueTrackedUpload } from "../../utils/uploadQueue";
import { fetchArchiveSource } from "./archiveSource";
import { createArchiveStaging } from "./staging";
import { createZipReader } from "./zipReader";
import { createHelperReader, formatOf } from "./helperReader";
import { probeExtractHelper } from "../extractHelper";
import { planArchiveEntries } from "./extractPlan";
import { validBasename } from "../duplicateDecisions";

const defaults = {
    findDuplicates: (file, { signal, index }) =>
        checkDuplicates([file], {
            index,
            signal,
        }).then(([result]) => result),
    fetchSource: fetchArchiveSource,
    probeHelper: (_format, options) => probeExtractHelper(options),
    createReader: (blob, options) =>
        options.format
            ? createHelperReader({ blob }, options)
            : createZipReader(blob),
    createStaging: createArchiveStaging,
    createFolder,
    enqueueTracked: enqueueTrackedUpload,
    scope: uploadScope,
    scopeSignal: uploadScopeSignal,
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
            .replace(/\.(?:zip|rar|7z)$/i, "")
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
        // uploads in flight at once; the shared queue itself allows six
        uploadWindow = 4,
        deps,
    } = {},
) {
    const d = { ...defaults, ...deps };
    let stage = "probe";
    const tag = (error, current = stage) => {
        if (error && typeof error === "object" && !error.stage)
            error.stage = current;
        return error;
    };
    const phase = async (name, work) => {
        try {
            return await work();
        } catch (error) {
            throw tag(error, name);
        }
    };
    try {
        const scope = d.scope();
        const assertCurrent = () => {
            signal?.throwIfAborted();
            if (!scope || d.scope() !== scope)
                throw Object.assign(new Error("archive_scope_changed"), {
                    code: "archive_scope_changed",
                });
        };
        assertCurrent();
        if (
            /\.part\d+\.rar$/i.test(record.name) ||
            /\.(?:r\d{2}|7z\.\d{3}|zip\.\d{3}|z\d{2})$/i.test(record.name)
        )
            throw Object.assign(new Error("archive_multivolume"), {
                code: "archive_multivolume",
            });
        const format = /\.(?:7z|rar)$/i.test(record.name)
            ? formatOf(record.name)
            : null;
        if (format) {
            onProgress?.({ phase: "helper-check" });
            const probe = await d.probeHelper(format, { signal });
            assertCurrent();
            const code =
                probe.status === "unreachable"
                    ? "helper_missing"
                    : probe.status === "outdated"
                    ? "helper_outdated"
                    : probe.status === "no_extractor" ||
                      (probe.formats && !probe.formats[format])
                    ? "no_extractor"
                    : probe.busy
                    ? "helper_busy"
                    : null;
            if (code) throw Object.assign(new Error(code), { code });
        }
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
        onProgress?.({ phase: "download" });
        stage = "download";
        const source = await phase("download", () =>
            d.fetchSource(record, { signal, assertCurrent }),
        );
        let reader;
        const duplicateIndex = onDuplicate
            ? createHashIndex({ getSnapshot, getScope: d.scope })
            : null;
        let staging;
        const active = new Set();
        let stopped;
        let stop;
        const stopPromise = new Promise((resolve) => {
            stop = resolve;
        });
        const halt = (error) => {
            if (!stopped) {
                stopped = error;
                stop(error);
            }
        };
        const cancelled = new Error("archive_cancelled");
        const check = () => {
            assertCurrent();
            if (stopped) throw stopped;
        };
        const wait = (work) =>
            Promise.race([
                work,
                stopPromise.then((error) => {
                    throw error;
                }),
            ]);
        const abort = () =>
            halt(signal.reason ?? new DOMException("Aborted", "AbortError"));
        signal?.addEventListener("abort", abort, { once: true });
        const scopeSignal = d.scopeSignal(scope);
        const scopeAbort = () =>
            halt(
                Object.assign(new Error("archive_scope_changed"), {
                    code: "archive_scope_changed",
                }),
            );
        scopeSignal?.addEventListener("abort", scopeAbort, { once: true });
        if (scopeSignal?.aborted) scopeAbort();
        const closeReader = async () => {
            const current = reader;
            reader = null;
            await current?.close?.();
        };
        const skipped = [];
        const liveMatch = (match) => {
            if (match.batch) return !!match.saved && liveMatch(match.saved);
            const { id, size, sha256, file_id, parts } = match;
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
            sourceRetainedReason: trashOriginal
                ? "incomplete"
                : "not-requested",
        };
        try {
            stage = format ? "send" : "extract";
            check();
            onProgress?.({ phase: "read" });
            reader = d.createReader(source.blob, {
                name: record.name,
                format,
                password,
                signal,
                onProgress: (progress) => {
                    if (progress.phase === "helper-send")
                        stage =
                            progress.total > 0 &&
                            progress.sent >= progress.total
                                ? "extract"
                                : "send";
                    if (progress.phase === "helper-extract") stage = "extract";
                    onProgress?.(progress);
                },
            });
            const entries = await reader.list({ password, signal });
            stage = "extract";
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
            // Extract the next file while earlier ones upload: at most the upload
            // window plus one waiting file are staged together, so only that many
            // of the largest entries need free space, not the whole archive.
            const IN_FLIGHT = uploadWindow + 1;
            const requiredBytes = plan.files
                .map((file) => file.size)
                .sort((x, y) => y - x)
                .slice(0, IN_FLIGHT)
                .reduce((sum, size) => {
                    if (size > Number.MAX_SAFE_INTEGER - sum)
                        throw new RangeError("archive_size_overflow");
                    return sum + size;
                }, 0);
            staging = await d.createStaging({
                requiredBytes,
                signal,
            });
            let extracted = 0;
            stage = "folder";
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
                stage = "extract";
                check();
                onProgress?.({
                    phase: "extract",
                    index: extracted,
                    total: totalFiles,
                    name: file.name,
                });
                await staging.write(
                    file.entryId,
                    reader.extract(file.entryId, { password, signal }),
                    { expectedBytes: file.size },
                );
                check();
                extracted++;
                onProgress?.({
                    phase: "extract",
                    index: extracted,
                    total: totalFiles,
                    name: file.name,
                });
                onProgress?.({
                    phase: "upload",
                    index,
                    total: totalFiles,
                    name: file.name,
                });
                stage = "folder";
                const staged = await wait(staging.getFile(file.entryId));
                const checked = onDuplicate
                    ? await wait(
                          d.findDuplicates(staged, {
                              signal,
                              index: duplicateIndex,
                          }),
                      )
                    : null;
                const matches =
                    checked?.status === "confirmed" ? [...checked.matches] : [];
                let batchCandidate;
                if (checked) {
                    const key = `${file.size}:${checked.sha256}`;
                    const previous = batchHashes.get(key);
                    if (previous) matches.push(previous);
                    else {
                        batchCandidate = {
                            batch: true,
                            name: file.name,
                            size: file.size,
                            sha256: checked.sha256,
                        };
                        batchHashes.set(key, batchCandidate);
                    }
                }
                check();
                let name = file.name;
                if (matches.length) {
                    const answer = duplicateAction
                        ? { action: duplicateAction }
                        : await wait(
                              onDuplicate({ name, size: file.size, matches }),
                          );
                    check();
                    const action =
                        typeof answer === "string" ? answer : answer?.action;
                    if (answer?.applyAll && ["skip", "keep"].includes(action))
                        duplicateAction = action;
                    if (action === "cancel") {
                        result.cancelled = true;
                        halt(cancelled);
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
                                    (match) =>
                                        match.batch ||
                                        (match.id && match.id !== record.id),
                                )
                                .map((match) =>
                                    match.batch
                                        ? match
                                        : {
                                              id: match.id,
                                              size: file.size,
                                              sha256: checked.sha256,
                                              file_id: match.file_id,
                                              parts: match.parts,
                                          },
                                ),
                        );
                        ensure(file.parentId);
                        await staging.remove(file.entryId);
                        result.skippedDuplicates++;
                        index++;
                        onProgress?.({
                            phase: "upload",
                            index,
                            total: totalFiles,
                            name,
                        });
                        continue;
                    }
                }
                check();
                while (active.size >= uploadWindow) {
                    await wait(
                        Promise.race([...active].map((job) => job.settled)),
                    );
                    check();
                }
                const parentID = ensure(file.parentId);
                stage = "upload";
                const upload = d.enqueueTracked({
                    file: new File([staged], name, {
                        type: staged.type,
                        lastModified: staged.lastModified,
                    }),
                    name,
                    parentID,
                    asMedia: false,
                    source: { archive: true },
                });
                if (batchCandidate) batchCandidate.id = upload.record?.id;
                const job = { upload };
                active.add(job);
                job.settled = (async () => {
                    try {
                        const outcome = await upload.completion;
                        assertCurrent();
                        if (outcome === "stored") {
                            result.stored++;
                            if (batchCandidate?.id) {
                                const current = d.getRecord(batchCandidate.id);
                                if (current)
                                    batchCandidate.saved = {
                                        id: batchCandidate.id,
                                        size: batchCandidate.size,
                                        sha256: batchCandidate.sha256,
                                        file_id: current.file_id,
                                        parts: current.parts,
                                    };
                            }
                        } else if (
                            outcome === "cancelled" ||
                            outcome === "scope-changed"
                        ) {
                            result.cancelled = true;
                            halt(cancelled);
                        } else result.failed++;
                        await staging.remove(file.entryId);
                        index++;
                        onProgress?.({
                            phase: "upload",
                            index,
                            total: totalFiles,
                            name,
                        });
                    } catch (error) {
                        halt(tag(error, "upload"));
                        index++;
                        onProgress?.({
                            phase: "upload",
                            index,
                            total: totalFiles,
                            name,
                        });
                    } finally {
                        active.delete(job);
                    }
                })();
            }
            await wait(Promise.all([...active].map((job) => job.settled)));
            check();
            if (!totalFiles)
                onProgress?.({ phase: "extract", index: 0, total: 0 });
            try {
                await closeReader();
            } catch (error) {
                result.cleanupError = error;
            }
            check();
            stage = "folder";
            if (!result.cancelled)
                for (const folder of plan.folders) ensure(folder.id);
            // Do not decide about the original until all cleanup operations finish.
        } catch (error) {
            if (error !== cancelled) throw tag(error);
            result.cancelled = true;
        } finally {
            signal?.removeEventListener("abort", abort);
            scopeSignal?.removeEventListener("abort", scopeAbort);
            // OPFS Files stay alive until every tracked consumer and cancellation settles.
            const pending = [...active];
            await Promise.allSettled(
                pending.map(async (job) => {
                    try {
                        await job.upload.cancel();
                    } finally {
                        await job.settled;
                    }
                }),
            );
            const errors = [];
            for (const close of [
                closeReader,
                () => staging?.dispose(),
                () => source.dispose(),
            ])
                try {
                    await close();
                } catch (error) {
                    errors.push(error);
                }
            if (errors.length) result.cleanupError ??= errors[0];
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
            result.sourceTrashUncertain =
                changed.length > 0 && d.scope() !== scope;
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
                        if (d.scope() !== scope)
                            result.sourceTrashUncertain = true;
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
    } catch (error) {
        throw tag(error);
    }
}
