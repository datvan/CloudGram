/**
 * Operations that touch both Telegram and the tree, kept out of the views so
 * the ordering rules live in one place:
 *
 * - Telegram first, then the records. If Telegram throws, the tree is intact
 *   and the delete can be retried; the other order would leave files in Saved
 *   Messages that nothing points at any more.
 * - Trash is a soft delete. Only "delete forever" touches Telegram.
 */
import { buildTreeFromPaths } from "./buildTreeFromPaths";
import downloadFile from "./downloadFile";
import { KEPT, entriesOf, isAbort } from "./pickers";
import { Store } from "../redux/store";
import { keptProgress } from "../redux/actions/progressAction";
import { collectSubtree, messageIdsOf, recordIdsOf } from "./tree";
import { cancelUploads, enqueueUpload, isQueued } from "./uploadQueue";
import { storyboardsOf } from "../services/storyboard";
import {
    batch,
    createFolder,
    getSnapshot,
    linkFile,
    removeRecords,
    withConverted,
} from "../services/drive";
import { TAB, liveTabs, readEntries, uploadScope } from "../services/uploadLog";
import { UPLOAD_OWNER } from "../config/security";
import { SPLIT_RAW } from "../config/features";
import { messagesOf } from "./splitPlan";
import { uploadLimit } from "./uploadLimit";
import { dropShares } from "../services/shares";
import { getClient } from "../services/telegram";
import { getTelegramMode } from "../services/account";
import { diag } from "../services/diag";

const trace = (fn) => {
    try {
        fn();
    } catch {
        // Diagnostics are optional.
    }
};

/**
 * Upload loose files, or a picked/dropped folder, under `parentID`.
 *
 * Folders of the same name merge. For files:
 *
 * - one still unfinished in the target folder under the same name and size
 *   (a closed tab, a failure) is uploaded into its old record, from the
 *   parts Telegram already has when the bytes are unchanged. Nothing is
 *   asked: it is the same upload, interrupted.
 * - one whose name is taken by a finished file is a conflict, as when
 *   copying in a file manager. `onConflict(conflicts)` decides for all of
 *   them at once and resolves to "replace" (the old file goes to the trash
 *   once the new one is up), "keep" (the new one is renamed "name (1).ext"),
 *   "skip", or "cancel", which uploads nothing at all. Without it they are
 *   skipped.
 * - one with no such name here, but a finished file of the same name and
 *   size in another folder, is likely already on Telegram.
 *   `onElsewhere(found)` decides for all of them: "link" adds a record
 *   sharing that file's message (linkFile) instead of uploading it again,
 *   "upload" sends it anyway, "cancel" uploads nothing. Without it they are
 *   uploaded. A linked file's original is never deleted: its bytes were
 *   never read, so nothing shows they are the ones Telegram has.
 * - one bigger than Telegram takes (uploadLimit) is not uploaded and counts
 *   as skipped. `onTooBig(files, limit)` is told, without being waited for,
 *   so the rest of the upload carries on. Each file comes with its
 *   `parentID` and `asMedia`, for sending the pieces it is cut into, and
 *   `parts`, how many of those pieces the folder already holds.
 *
 * Resolves to how many files were `queued`, `resumed`, `replaced`,
 * `renamed`, `linked` and `skipped`.
 */
export async function uploadEntries(
    entries,
    parentID,
    {
        asMedia = false,
        removeOriginal = false,
        onConflict,
        onElsewhere,
        onTooBig,
        group,
        run,
        signal,
        ownerSignal,
    } = {},
) {
    trace(() =>
        diag("upload.entries.start", { run: run?.diagId, n: entries.length }),
    );
    if (!entries.length)
        trace(() =>
            diag("upload.entries.stop", { run: run?.diagId, reason: "empty" }),
        );
    const scope = uploadScope();
    const tree = buildTreeFromPaths(entries);
    const snapshot = getSnapshot();
    const { folders, named, uploaded, byId, parts } = uploadIndex(snapshot);
    const reserved = new Set();
    const nextName = new Map();
    const realId = new Map();
    const parentOf = (item) =>
        item.parentTempId ? realId.get(item.parentTempId) : parentID;

    // Uploading the same folder twice merges into the existing one. Folders
    // still missing are only made once the conflicts are settled, so a
    // cancelled upload leaves nothing behind; nothing in them can conflict.
    // buildTreeFromPaths lists parents before children.
    const missing = [];
    for (const folder of tree.folders) {
        const parent = parentOf(folder);
        const existing =
            parent !== MISSING &&
            folders.get(parent ?? undefined)?.get(folder.name);
        realId.set(folder.tempId, existing ? existing.id : MISSING);
        if (!existing) missing.push(folder);
    }

    let placed = tree.files.map((entry) => {
        const parent = parentOf(entry);
        const name = entry.name ?? entry.file.name;
        const there =
            parent === MISSING ? [] : named.get(nameKey(parent, name)) ?? [];

        return {
            entry,
            parent,
            name,
            unfinished:
                entry.duplicateUpload || entry.candidateOnly
                    ? undefined
                    : there.unfinished?.get(entry.file.size),
            taken: there.taken,
            elsewhere:
                entry.duplicateUpload || entry.candidateOnly || there.length
                    ? undefined
                    : uploaded.get(sizeKey(name, entry.file.size)),
        };
    });

    // what Telegram would refuse after hours of sending is stopped here
    const limit = uploadLimit();
    // with SPLIT_RAW nothing is too big: a bigger file goes up in slices
    const oversize = SPLIT_RAW
        ? []
        : placed.filter((p) => p.entry.file.size > limit);
    // the panel row saying it was not sent; the pieces' upload finds it again
    // by this id to say what became of the original
    for (const p of oversize) p.keptId = `kept:${Math.random()}`;
    if (oversize.length) {
        const oversized = new Set(oversize);
        placed = placed.filter((p) => !oversized.has(p));
        onTooBig?.(
            oversize.map((p) => ({
                name: p.name,
                size: p.entry.file.size,
                file: p.entry.file,
                // to delete the original once every piece is up
                handle: p.entry.handle,
                removeOriginal,
                keptId: p.keptId,
                // where the cut pieces should go, and how
                // a folder still to be made is not there yet: the pieces go
                // to the folder the whole upload was aimed at
                parentID: p.parent === MISSING ? parentID : p.parent,
                asMedia,
                // parts of it already in that folder: it was cut before
                parts:
                    p.parent === MISSING
                        ? 0
                        : parts
                              .get(p.parent ?? null)
                              ?.get(p.name.replace(/\.[^.]+$/, ""))?.size ?? 0,
            })),
            limit,
        );
    }

    // unfinished matches may have a log entry: the parts already sent, and
    // whether another open tab is uploading the file right now
    let logOf = new Map();
    let live = new Set();
    if (placed.some((p) => p.unfinished)) {
        [logOf, live] = await Promise.all([
            readEntries().then((all) => new Map(all.map((e) => [e.id, e]))),
            liveTabs(),
        ]);
    }

    const conflicts = placed.filter(
        (p) => !p.entry.duplicateUpload && !p.unfinished && p.taken,
    );
    const choice = conflicts.length
        ? (await onConflict?.(
              conflicts.map((p) => ({
                  name: p.name,
                  size: p.entry.file.size,
                  existingSize: p.taken.size,
              })),
          )) ?? "skip"
        : null;

    const counts = {
        queued: 0,
        resumed: 0,
        replaced: 0,
        renamed: 0,
        linked: 0,
        skipped: oversize.length,
    };
    if (choice === "cancel") {
        trace(() =>
            diag("upload.entries.stop", { run: run?.diagId, reason: "cancel" }),
        );
        return { ...counts, reason: "Đã huỷ tải lên." };
    }

    const found = placed.filter((p) => p.elsewhere);
    const link = found.length
        ? (await onElsewhere?.(
              found.map((p) => ({
                  name: p.name,
                  size: p.entry.file.size,
                  // the folder it is in; null for the top level
                  where: byId.get(p.elsewhere.parent)?.name ?? null,
              })),
          )) ?? "upload"
        : null;
    if (link === "cancel") {
        trace(() =>
            diag("upload.entries.stop", { run: run?.diagId, reason: "cancel" }),
        );
        return { ...counts, reason: "Đã huỷ tải lên." };
    }
    if (
        signal?.aborted ||
        ownerSignal?.aborted ||
        (UPLOAD_OWNER && (scope === null || scope !== uploadScope()))
    ) {
        trace(() =>
            diag("upload.entries.stop", { run: run?.diagId, reason: "scope" }),
        );
        return {
            ...counts,
            reason: "Tài khoản đã thay đổi; không thể bắt đầu tải lên.",
        };
    }

    batch(() => {
        for (const folder of missing) {
            const record = createFolder(folder.name, parentOf(folder));
            realId.set(folder.tempId, record.id);
        }
        const queue = (p, extra = {}) =>
            enqueueUpload({
                file: p.entry.file,
                name: p.name,
                handle: p.entry.handle,
                path: p.entry.path,
                asMedia,
                removeOriginal,
                group,
                run,
                diagKind: extra.replaces
                    ? "replace"
                    : extra.name
                    ? "rename"
                    : "new",
                parentID: parentOf(p.entry),
                ...extra,
            });

        // A file not sent leaves its original on disk; with "xoá sau khi tải lên"
        // that is said in the transfer panel, one row per file, with the reason.
        const keep = (p, reason) => {
            if (removeOriginal)
                Store.dispatch(
                    keptProgress(
                        p.keptId ?? `kept:${Math.random()}`,
                        p.name,
                        reason,
                    ),
                );
        };

        for (const p of oversize) keep(p, KEPT.tooBig);

        trace(() => {
            const plan = {
                queued: 0,
                replaced: 0,
                renamed: 0,
                linked: 0,
                skipped: counts.skipped,
            };
            for (const p of placed) {
                if (p.unfinished) {
                    const log = logOf.get(p.unfinished.id);
                    if (
                        isQueued(p.unfinished.id) ||
                        (log && log.tab !== TAB && live.has(log.tab)) ||
                        log?.messageId ||
                        log?.sending
                    )
                        plan.skipped++;
                } else if (p.elsewhere && link === "link") plan.linked++;
                else if (!p.taken) plan.queued++;
                else if (choice === "replace") plan.replaced++;
                else if (choice === "keep") plan.renamed++;
                else plan.skipped++;
            }
            diag("upload.entries.plan", {
                run: run?.diagId,
                ...plan,
                oversize: oversize.length,
                unfinished: placed.filter((p) => p.unfinished).length,
                elsewhere: found.length,
            });
        });
        for (const p of placed) {
            const { entry, unfinished, taken } = p;
            if (unfinished) {
                const log = logOf.get(unfinished.id);
                if (
                    isQueued(unfinished.id) ||
                    (log && log.tab !== TAB && live.has(log.tab)) ||
                    // its message may be out already; the resume banner looks
                    // for it in Saved Messages instead of sending a second copy
                    log?.messageId ||
                    log?.sending
                ) {
                    counts.skipped += 1;
                    keep(p, KEPT.busy);
                    continue;
                }
                const unchanged =
                    log?.lastModified == null ||
                    log.lastModified === entry.file.lastModified;
                const record = enqueueUpload({
                    file: entry.file,
                    recordId: unfinished.id,
                    handle: entry.handle,
                    path: entry.path,
                    asMedia: log?.asMedia ?? asMedia,
                    resume: unchanged ? log?.resume : undefined,
                    replaces: log?.replaces,
                    // picked again just now, so what was chosen just now
                    removeOriginal,
                    run,
                });
                if (record) counts.resumed += 1;
                else
                    counts.reason =
                        "Không thể đưa một số tệp vào hàng tải lên.";
            } else if (p.elsewhere && link === "link") {
                // p.parent is MISSING for a folder made only just now
                linkFile(p.elsewhere, parentOf(entry), p.name);
                counts.linked += 1;
                keep(p, KEPT.linked);
            } else if (
                (entry.duplicateUpload &&
                    (taken || named.has(nameKey(parentOf(entry), p.name)))) ||
                (entry.candidateOnly &&
                    !taken &&
                    named.has(nameKey(parentOf(entry), p.name))) ||
                (!taken && reserved.has(nameKey(parentOf(entry), p.name)))
            ) {
                const name = freeName(
                    named,
                    reserved,
                    nextName,
                    parentOf(entry),
                    p.name,
                );
                reserved.add(nameKey(parentOf(entry), name));
                if (queue(p, { name, group: undefined })) counts.renamed += 1;
                else
                    counts.reason =
                        "Không thể đưa một số tệp vào hàng tải lên.";
            } else if (!taken) {
                reserved.add(nameKey(parentOf(entry), p.name));
                if (queue(p)) counts.queued += 1;
                else
                    counts.reason =
                        "Không thể đưa một số tệp vào hàng tải lên.";
            } else if (choice === "replace") {
                if (queue(p, { replaces: taken.id })) counts.replaced += 1;
                else
                    counts.reason =
                        "Không thể đưa một số tệp vào hàng tải lên.";
            } else if (choice === "keep") {
                const name = freeName(
                    named,
                    reserved,
                    nextName,
                    parentOf(entry),
                    p.name,
                );
                // taken from now on, for the next file of this batch
                reserved.add(nameKey(parentOf(entry), name));
                // renamed, so it is no piece of the cut: not counted for the group
                if (queue(p, { name, group: undefined })) counts.renamed += 1;
                else
                    counts.reason =
                        "Không thể đưa một số tệp vào hàng tải lên.";
            } else {
                counts.skipped += 1;
                keep(p, KEPT.skipped);
            }
        }
    });
    if (counts.reason)
        trace(() =>
            diag("upload.entries.stop", {
                run: run?.diagId,
                reason: "enqueueFailed",
            }),
        );
    return counts;
}

// the parent of what goes into a folder not made yet
const MISSING = Symbol("missing folder");

const nameKey = (parent, name) => `${parent ?? ""}\n${name}`;
const sizeKey = (name, size) => `${size}\n${name}`;

let indexedSnapshot;
let cachedUploadIndex;

function uploadIndex(snapshot) {
    if (snapshot === indexedSnapshot) return cachedUploadIndex;
    const folders = new Map();
    const named = new Map();
    const uploaded = new Map();
    const byId = new Map();
    const parts = new Map();
    for (const record of snapshot.records) {
        if (!byId.has(record.id)) byId.set(record.id, record);
        if (record.trashedAt) continue;
        if (record.type === "folder") {
            const parent = record.parent ?? undefined;
            if (!folders.has(parent)) folders.set(parent, new Map());
            const siblings = folders.get(parent);
            if (!siblings.has(record.name)) siblings.set(record.name, record);
        }
        const key = nameKey(record.parent, record.name);
        if (!named.has(key))
            named.set(key, { length: 0, unfinished: new Map() });
        const group = named.get(key);
        group.length++;
        if (record.type === "file") {
            if (record.file_id != null) {
                group.taken ??= record;
                uploaded.set(sizeKey(record.name, record.size), record);
                const match = /^(.*)\.part(\d{2,4})\.([A-Za-z0-9]+)$/.exec(
                    record.name,
                );
                if (match) {
                    const parent = record.parent ?? null;
                    if (!parts.has(parent)) parts.set(parent, new Map());
                    const bases = parts.get(parent);
                    if (!bases.has(match[1])) bases.set(match[1], new Set());
                    bases.get(match[1]).add(Number(match[2]));
                }
            } else if (!group.unfinished.has(record.size)) {
                group.unfinished.set(record.size, record);
            }
        }
    }
    indexedSnapshot = snapshot;
    cachedUploadIndex = { folders, named, uploaded, byId, parts };
    return cachedUploadIndex;
}

/** "name (1).ext", "name (2).ext"... whichever is free in the folder. */
function freeName(named, reserved, nextName, parent, name) {
    const dot = name.lastIndexOf(".");
    const [stem, ext] =
        dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    const key = nameKey(parent, name);
    for (let n = nextName.get(key) ?? 1; ; n += 1) {
        const candidate = `${stem} (${n})${ext}`;
        const candidateKey = nameKey(parent, candidate);
        if (!named.has(candidateKey) && !reserved.has(candidateKey)) {
            nextName.set(key, n + 1);
            return candidate;
        }
    }
}

/**
 * Walk a drop's DataTransfer into `{ file, path }` pairs, folders included.
 * Must be called synchronously inside the drop handler: the items list is
 * emptied once the event returns, so the entries are grabbed up front.
 */
export async function readDrop(dataTransfer, scan) {
    const items = Array.from(dataTransfer.items ?? []).filter(
        (item) => item.kind === "file",
    );
    // Chrome and Edge hand out file handles too, which is what lets a closed
    // tab resume without the files being dropped again (pickers.js)
    const handles = items.map((item) => item.getAsFileSystemHandle?.());
    const roots = [];
    for (const item of items) {
        const entry = item.webkitGetAsEntry?.();
        if (entry) roots.push(entry);
    }
    const loose = Array.from(dataTransfer.files ?? []);
    if (items.length && handles.every(Boolean)) {
        try {
            const resolved = await Promise.all(handles);
            if (resolved.every(Boolean)) {
                const lists = [];
                for (const handle of resolved)
                    lists.push(await entriesOf(handle, scan));
                scan?.done();
                return lists.flat();
            }
        } catch (error) {
            // what was found so far may be uploading already; walking it all
            // again the other way would queue it twice
            if (isAbort(error) || scan?.handed) throw error;
            // fall back to the entries grabbed above
            scan?.restart();
        }
    }
    if (!roots.length) {
        const entries = loose.map((file) => ({ file, path: file.name }));
        for (const entry of entries) {
            scan?.add(entry.file);
            if (scan?.found(entry)) await scan.wait();
        }
        scan?.done();
        return scan?.streaming ? [] : entries;
    }
    const lists = [];
    for (const entry of roots) lists.push(await walk(entry, "", scan));
    scan?.done();
    return lists.flat();
}

async function walk(entry, prefix, scan) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isFile) {
        const file = await new Promise((resolve, reject) =>
            entry.file(resolve, reject),
        );
        scan?.add(file);
        if (scan?.found({ file, path })) await scan.wait();
        return scan?.streaming ? [] : [{ file, path }];
    }
    const reader = entry.createReader();
    const entries = [];
    // readEntries hands back at most ~100 at a time; keep going until empty
    for (;;) {
        const batch = await new Promise((resolve, reject) =>
            reader.readEntries(resolve, reject),
        );
        if (!batch.length) break;
        let files = [];
        const readFiles = async () => {
            const read = await Promise.all(
                files.map(
                    (child) =>
                        new Promise((resolve, reject) =>
                            child.file(resolve, reject),
                        ),
                ),
            );
            for (let i = 0; i < files.length; i += 1) {
                const item = {
                    file: read[i],
                    path: `${path}/${files[i].name}`,
                };
                scan?.add(item.file);
                if (scan?.found(item)) await scan.wait();
                if (!scan?.streaming) entries.push(item);
            }
            files = [];
        };
        for (const child of batch) {
            scan?.check();
            if (child.isFile) {
                files.push(child);
                if (files.length === 64) await readFiles();
            } else {
                await readFiles();
                entries.push(...(await walk(child, path, scan)));
            }
        }
        await readFiles();
    }
    scan?.check();
    return entries;
}

// files fetched at once; they share one pool of parts in flight
// (transfer.js), so more at once only spreads it thinner
const DOWNLOADS_AT_ONCE = 3;

export async function downloadMany(records) {
    const files = records.filter(
        (record) => record.type === "file" && record.file_id != null,
    );
    let next = 0;
    await Promise.all(
        Array.from(
            { length: Math.min(DOWNLOADS_AT_ONCE, files.length) },
            async () => {
                while (next < files.length) {
                    const record = files[next++];
                    await downloadFile(record.id, record.file_id, record.name);
                }
            },
        ),
    );
}

// collectSubtree treats its root as a folder, so a file is its own subtree
function subtreeOf(records, id) {
    const self = records.find((r) => r.id === id);
    if (!self) return { folders: [], files: [] };
    if (self.type === "file") return { folders: [], files: [self] };
    return collectSubtree(records, id);
}

/** Linked copies (linkFile) outside these subtrees that share a message with them. */
export function linksOutside(records, ids) {
    const inside = new Set();
    const messages = new Set();
    for (const id of ids) {
        const subtree = subtreeOf(records, id);
        recordIdsOf(subtree).forEach((x) => inside.add(x));
        messageIdsOf(subtree).forEach((x) => messages.add(x));
    }
    return records.filter(
        (r) =>
            !inside.has(r.id) && r.file_id != null && messages.has(r.file_id),
    );
}

/** Everything that would go if these were deleted forever. */
export function countForever(ids) {
    const { records } = getSnapshot();
    ids = withConverted(ids);
    let folders = 0;
    let files = 0;
    for (const id of ids) {
        const subtree = subtreeOf(records, id);
        folders += subtree.folders.length;
        files += subtree.files.length;
    }
    return { folders, files, links: linksOutside(records, ids) };
}

/** withLinks: also delete the linked copies elsewhere, so the message goes too. */
export async function deleteForever(ids, { withLinks = false } = {}) {
    const { records } = getSnapshot();
    ids = withConverted(ids);
    if (withLinks)
        ids = [...ids, ...linksOutside(records, ids).map((r) => r.id)];
    const recordIds = new Set();
    const messageIds = new Set();
    for (const id of ids) {
        // Counted again rather than reusing the dialog's snapshot: a folder
        // upload may have added records to this subtree meanwhile.
        const subtree = subtreeOf(records, id);
        recordIdsOf(subtree).forEach((x) => recordIds.add(x));
        messageIdsOf(subtree).forEach((x) => messageIds.add(x));
    }
    // a linked copy (linkFile) left elsewhere still needs its message
    for (const r of records)
        if (!recordIds.has(r.id))
            messagesOf(r).forEach((x) => messageIds.delete(x));

    cancelUploads([...recordIds]);
    // a file deleted for good must not stay downloadable through its link;
    // a dead link left in the tree is harmless, a live one is not
    await dropShares(records.filter((r) => recordIds.has(r.id)));
    // the storyboard goes with the last record of its video
    storyboardsOf(
        records.filter((r) => recordIds.has(r.id)),
        messageIds,
    )
        .filter(
            (message) =>
                !records.some(
                    (r) =>
                        !recordIds.has(r.id) &&
                        r.storyboard?.message === message,
                ),
        )
        .forEach((x) => messageIds.add(x));
    // Override covers survive until their last referencing record goes.
    for (const r of records)
        if (
            recordIds.has(r.id) &&
            r.thumbnail &&
            !records.some(
                (other) =>
                    !recordIds.has(other.id) && other.thumbnail === r.thumbnail,
            )
        )
            messageIds.add(r.thumbnail);
    // The vault forgets them first: should that save fail, the messages stay
    // as orphans in Saved Messages rather than the tree pointing at nothing
    const client = getClient();
    const covers = records.filter(
        (r) => recordIds.has(r.id) && r.thumbnailBlob?.message != null,
    );
    const mode = covers.length
        ? await getTelegramMode(client).catch(() => null)
        : null;
    await removeRecords([...recordIds]);
    const savedMode = covers.length
        ? await getTelegramMode(client).catch(() => null)
        : null;
    const remaining = getSnapshot().records;
    for (const other of remaining)
        if (!other.deleted && other.thumbnailBlob?.message != null)
            messageIds.delete(other.thumbnailBlob.message);
    for (const r of covers) {
        const cover = r.thumbnailBlob?.message;
        if (!Number.isSafeInteger(cover) || cover <= 0) continue;
        const safe =
            mode === savedMode &&
            (r.tg == null || r.tg === "private" || r.tg === "shared") &&
            (r.tg === "shared" ? mode === "shared" : mode === "private") &&
            !records.some(
                (other) =>
                    recordIds.has(other.id) &&
                    other.thumbnailBlob?.message === cover &&
                    (other.tg === "shared"
                        ? mode !== "shared"
                        : mode !== "private"),
            ) &&
            ![
                ...records.filter((other) => !recordIds.has(other.id)),
                ...remaining,
            ].some(
                (other) =>
                    !other.deleted &&
                    [
                        other.thumbnail,
                        other.thumbnailBlob?.message,
                        other.storyboard?.message,
                        ...messagesOf(other),
                    ].includes(cover),
            );
        if (safe) messageIds.add(cover);
        else messageIds.delete(cover);
    }
    if (messageIds.size) {
        await client.deleteMessages("me", [...messageIds], {
            revoke: true,
        });
    }
}

export function emptyTrash(options) {
    const trashed = getSnapshot().records.filter((r) => r.trashedAt);
    return deleteForever(
        trashed.map((r) => r.id),
        options,
    );
}
