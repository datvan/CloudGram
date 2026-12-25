/**
 * Import Dropbox shared links into the drive, folders and all.
 *
 * The server only turns a link into a download URL (see server/dropbox.js);
 * the bytes come straight from Dropbox to this tab. A folder arrives as one
 * ZIP that Dropbox builds on the fly, which is read as it streams in: every
 * folder inside it becomes a folder here, and every file is handed to the
 * upload queue the moment its last byte arrives, so the import never waits
 * for Telegram and never holds the whole archive.
 *
 * Imports run one link at a time and live here rather than in the dialog, so
 * closing the dialog does not stop them.
 */
import { useSyncExternalStore } from "react";
import { v4 as uuid4 } from "uuid";

import { api, describeError } from "./api";
import {
    createFolder,
    flush,
    getSnapshot,
    mergeDropbox,
    update,
} from "./drive";
import { dropEntry, entryOf, logEntry, uploadScope } from "./uploadLog";
import { UPLOAD_OWNER } from "../config/security";
import { onClientChange } from "./telegram";
import { ZipError, ZipReader } from "./zipStream";
import { findFolder, isHidden } from "../utils/tree";
import { formatSize } from "../utils/format";
import { uploadLimit } from "../utils/uploadLimit";
import { enqueueUpload, isQueued } from "../utils/uploadQueue";
import { planDropboxUpdate } from "../utils/dropboxDiff";

// file bytes are folded into a Blob every few MB so they leave the JS heap
const MERGE_BYTES = 8 * 1024 * 1024;
// the most a file may weigh: what this account can send, and never past 4 GiB
// (uploadLimit is unlimited with the feature switched off, which leaves 4 GiB)
const MAX_FILE = 4 * 1024 * 1024 * 1024;
const maxFile = () => Math.min(MAX_FILE, uploadLimit());

const LINK = /^https:\/\/(www\.)?dropbox\.com\/(scl\/f[oi]|sh|s)\/\S+$/;
const FOLDER_LINK = /^https:\/\/(www\.)?dropbox\.com\/(scl\/fo|sh)\//;

export const isDropboxLink = (value) => LINK.test(value.trim());

const MIME = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    heic: "image/heic",
    mp4: "video/mp4",
    m4v: "video/x-m4v",
    mov: "video/quicktime",
    mkv: "video/x-matroska",
    webm: "video/webm",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    wav: "audio/wav",
    pdf: "application/pdf",
    zip: "application/zip",
    txt: "text/plain",
};

const mimeOf = (name) => MIME[name.split(".").pop()?.toLowerCase() ?? ""] ?? "";

const ZIP_MESSAGES = {
    zip_compressed: "Dropbox gửi về một ZIP có nén, chưa hỗ trợ.",
    zip_encrypted: "ZIP có mật khẩu, không đọc được.",
    zip_crc: "Dữ liệu tải về bị hỏng, hãy thử lại.",
    zip_truncated: "Kết nối tới Dropbox bị ngắt giữa chừng, hãy thử lại.",
    zip_corrupt: "Dropbox không trả về thư mục dạng ZIP như mong đợi.",
};

// ----- store ------------------------------------------------------------------

let jobs = [];
let nextId = 1;
let running = false;
let lastDropboxCall = 0;
const listeners = new Set();
const owns = (job) =>
    !UPLOAD_OWNER || (job.scope !== null && job.scope === uploadScope());

onClientChange(() => {
    if (!UPLOAD_OWNER) return;
    for (const job of jobs) if (!owns(job)) job.abort.abort();
    jobs = jobs.filter(owns);
    publish();
});

function publish() {
    jobs = [...jobs];
    for (const listener of listeners) listener();
}

function patch(job, changes) {
    Object.assign(job, changes);
    publish();
}

const subscribe = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
};

export function useImports() {
    return useSyncExternalStore(subscribe, () => jobs);
}

/** True while a link is still downloading, for the leave-page warning. */
export const importsBusy = () =>
    jobs.some((j) => j.status === "waiting" || j.status === "working");

export function clearFinished() {
    // a failed link cleared away is not offered for resuming either
    for (const job of jobs)
        if (job.status === "error" && owns(job)) dropEntry(job.logId);
    jobs = jobs.filter((j) => j.status === "waiting" || j.status === "working");
    publish();
}

/** Queue links for import under `parentID` (null is My Drive). */
export function startImport(links, parentID, { asMedia = false } = {}) {
    if (UPLOAD_OWNER && !uploadScope()) return;
    for (const link of links) {
        // logged until the link has been read to the end, so a tab closed
        // while the ZIP is still coming down can run the link again
        const logId = `import:${uuid4()}`;
        logEntry(logId, {
            kind: "import",
            link: link.trim(),
            parentID,
            asMedia,
            queuedAt: Date.now(),
        });
        jobs.push({
            scope: uploadScope(),
            id: nextId++,
            logId,
            link: link.trim(),
            parentID,
            asMedia,
            status: "waiting",
            name: "",
            received: 0,
            total: 0,
            files: 0,
            skipped: [],
            error: "",
            abort: new AbortController(),
        });
    }
    publish();
    pump();
}

export function startUpdate(rootId, link, options = {}) {
    if (UPLOAD_OWNER && !uploadScope()) return;
    const active = jobs.find(
        (job) =>
            job.mode === "update" &&
            job.parentID === rootId &&
            (job.status === "waiting" || job.status === "working"),
    );
    if (active) return active;
    const root = getSnapshot().byId.get(rootId);
    link = (link ?? root?.dropbox?.link ?? "").trim();
    const asMedia = options.asMedia ?? root?.dropbox?.asMedia ?? false;
    const logId = `import:${uuid4()}`;
    logEntry(logId, {
        kind: "import",
        link,
        parentID: rootId,
        asMedia,
        update: true,
        queuedAt: Date.now(),
    });
    const job = {
        scope: uploadScope(),
        id: nextId++,
        logId,
        mode: "update",
        link,
        parentID: rootId,
        asMedia,
        status: "waiting",
        name: root?.name ?? "",
        received: 0,
        total: 0,
        files: 0,
        skipped: [],
        error: "",
        kept: 0,
        changed: [],
        found: 0,
        abort: new AbortController(),
    };
    jobs.push(job);
    publish();
    pump();
    return job;
}

async function pump() {
    if (running) return;
    running = true;
    try {
        for (;;) {
            const job = jobs.find((j) => j.status === "waiting");
            if (!job) break;
            if (!owns(job)) {
                patch(job, { status: "cancelled" });
                continue;
            }
            patch(job, { status: "working" });
            try {
                if (job.mode === "update") await runUpdate(job);
                else await run(job);
                // "done" only once the vault holds what was brought in
                await flush();
                patch(job, { status: "done" });
                if (owns(job)) dropEntry(job.logId);
            } catch (error) {
                if (!owns(job) || job.abort.signal.aborted) {
                    patch(job, { status: "cancelled" });
                    if (owns(job)) dropEntry(job.logId);
                } else patch(job, { status: "error", error: explain(error) });
            }
        }
    } finally {
        running = false;
    }
}

/**
 * Stop one link. Files already handed to the upload queue keep going; the
 * rest of the folder is not fetched.
 */
export function cancelImport(id) {
    const job = jobs.find((j) => j.id === id);
    if (!job) return;
    if (job.status === "waiting") patch(job, { status: "cancelled" });
    else if (job.status === "working") job.abort.abort();
}

function explain(error) {
    if (error instanceof ZipError)
        return ZIP_MESSAGES[error.code] ?? error.code;
    if (error instanceof TypeError)
        return "Không tải được trực tiếp từ Dropbox. Kiểm tra mạng rồi thử lại.";
    return describeError(error);
}

// ----- one link -------------------------------------------------------------

function nameFrom(res, fallback) {
    const header = res.headers.get("content-disposition") ?? "";
    const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
    if (star) {
        try {
            return decodeURIComponent(star[1].trim());
        } catch {
            // fall through to the plain form
        }
    }
    const plain = /filename="([^"]*)"/i.exec(header);
    return plain?.[1] || fallback;
}

/** Folders by path inside one import, created or found on first use. */
function folderMaker(rootId) {
    const ids = new Map([["", rootId]]);
    const ensure = (path) => {
        if (ids.has(path)) return ids.get(path);
        const cut = path.lastIndexOf("/");
        const parent = ensure(cut < 0 ? "" : path.slice(0, cut));
        const name = path.slice(cut + 1);
        const { records, byId } = getSnapshot();
        const existing =
            records.find(
                (r) =>
                    r.type === "folder" &&
                    r.dropbox?.root === rootId &&
                    r.dropbox.path?.normalize("NFC") ===
                        path.normalize("NFC") &&
                    !isHidden(byId, r),
            ) ?? findFolder(records, parent, name);
        const dropbox = { root: rootId, path };
        if (existing) mergeDropbox(existing, dropbox);
        const id = existing
            ? existing.id
            : createFolder(name, parent, { dropbox }).id;
        ids.set(path, id);
        return id;
    };
    return ensure;
}

/**
 * The record of a file already there under the same name and size, if any. A
 * record without a file_id is a file whose upload was cut short; it is filled
 * again rather than skipped, which is what lets a link be run a second time
 * after the tab was closed.
 */
function sameFile(parentID, name, size) {
    return getSnapshot().records.find(
        (r) =>
            r.type === "file" &&
            !r.trashedAt &&
            (r.parent ?? null) === (parentID ?? null) &&
            r.name === name &&
            r.size === size,
    );
}

/** Collects one file's bytes into Blobs as they arrive. */
function collector() {
    const parts = [];
    let pending = [];
    let pendingBytes = 0;
    let size = 0;
    return {
        add(bytes) {
            size += bytes.length;
            if (size > maxFile()) return;
            pending.push(bytes.slice());
            pendingBytes += bytes.length;
            if (pendingBytes >= MERGE_BYTES) {
                parts.push(new Blob(pending));
                pending = [];
                pendingBytes = 0;
            }
        },
        get size() {
            return size;
        },
        file(name) {
            return new File([...parts, ...pending], name, {
                type: mimeOf(name),
            });
        },
    };
}

function enqueue(job, parentID, fileName, bytes, dropbox, existing) {
    const resume =
        existing?.size === bytes.size &&
        !entryOf(existing.id)?.resume?.encrypted
            ? entryOf(existing.id)?.resume
            : undefined;
    if (existing && existing.size !== bytes.size)
        update(existing.id, { size: bytes.size });
    enqueueUpload({
        file: bytes.file(fileName),
        parentID,
        name: fileName,
        asMedia: job.asMedia,
        recordId: existing?.id,
        dropbox,
        resume,
        source: {
            dropbox: job.link,
            parent: job.parentID,
            ...(job.mode === "update" ? { update: true } : {}),
        },
    });
    job.files += 1;
}

const wait = (ms, signal) =>
    new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", abort);
            resolve();
        }, ms);
        const abort = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        signal.addEventListener("abort", abort, { once: true });
    });

async function readBytes(res, job, onBytes, assertCurrent) {
    const reader = res.body.getReader();
    let lastPublish = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            assertCurrent();
            if (done) break;
            onBytes(value);
            job.received += value.length;
            const now = Date.now();
            if (now - lastPublish > 250) {
                lastPublish = now;
                publish();
            }
        }
    } catch (error) {
        reader.cancel().catch(() => {});
        throw error;
    } finally {
        reader.releaseLock();
    }
}

async function runUpdate(job) {
    const { signal } = job.abort;
    const current = () => {
        signal.throwIfAborted();
        if (!owns(job)) throw new Error("Import account changed");
    };
    const liveRoot = () => {
        const { byId } = getSnapshot();
        const root = byId.get(job.parentID);
        if (
            !root ||
            root.deleted ||
            root.type !== "folder" ||
            isHidden(byId, root)
        )
            throw new Error("Thư mục này không còn nữa.");
        return root;
    };
    liveRoot();
    const call = async (fn, retries = { count: 0 }, paced = true) => {
        for (;;) {
            current();
            if (paced) {
                const delay = 700 - (Date.now() - lastDropboxCall);
                if (delay > 0) await wait(delay, signal);
                current();
                lastDropboxCall = Date.now();
            }
            try {
                const result = await fn();
                current();
                return result;
            } catch (error) {
                current();
                if (error.status !== 429 || retries.count >= 5) throw error;
                retries.count++;
                await wait(
                    Math.min(60, Math.max(10, Number(error.retryAfter) || 0)) *
                        1000,
                    signal,
                );
            }
        }
    };
    const { files } = await call(() => api.listDropbox(job.link, signal));
    current();
    const state = getSnapshot();
    const root = liveRoot();
    const plan = planDropboxUpdate(state.records, job.parentID, files);
    patch(job, {
        kept: plan.kept,
        changed: plan.changed,
        found: plan.fresh.length,
        total: plan.fresh.reduce((sum, file) => sum + file.size, 0),
    });
    if (root.dropbox?.link !== job.link) {
        const liveFiles = state.records.filter((record) => {
            if (
                record.type !== "file" ||
                record.deleted ||
                isHidden(state.byId, record)
            )
                return false;
            const seen = new Set();
            let node = record;
            while (node && !seen.has(node.id)) {
                if (node.id === job.parentID) return true;
                seen.add(node.id);
                node = state.byId.get(node.parent);
            }
            return false;
        });
        const unfinished = plan.fresh.filter((file) => file.recordId);
        const equalSize = unfinished.some(
            (file) => state.byId.get(file.recordId)?.size === file.size,
        );
        if (
            liveFiles.length &&
            !plan.kept &&
            !equalSize &&
            (plan.changed.length + unfinished.length) * 2 < liveFiles.length
        )
            throw new Error(
                "Link này không khớp với thư mục. Kiểm tra lại link.",
            );
    }
    current();
    mergeDropbox(root, { link: job.link, asMedia: Boolean(job.asMedia) });
    for (const item of plan.adopt) {
        const record = state.byId.get(item.id);
        if (record)
            mergeDropbox(record, {
                root: job.parentID,
                path: item.path,
                size: item.size,
            });
    }
    const ensure = folderMaker(job.parentID);
    for (const file of plan.fresh) {
        current();
        liveRoot();
        const name = file.path.slice(file.path.lastIndexOf("/") + 1);
        if (file.recordId && isQueued(file.recordId)) {
            job.skipped.push({ name, reason: "đang tải lên" });
            continue;
        }
        if (file.size > maxFile()) {
            job.skipped.push({
                name,
                reason: `quá giới hạn ${formatSize(maxFile())} của Telegram`,
            });
            continue;
        }
        let bytes;
        let skipped = false;
        const retries = { count: 0 };
        for (let attempt = 0; attempt < 2; attempt++) {
            let url;
            try {
                ({ url } = await call(
                    () => api.resolveDropboxFile(job.link, file.path, signal),
                    retries,
                ));
            } catch (error) {
                current();
                if (![400, 404, 422].includes(error.status)) throw error;
                job.skipped.push({ name, reason: describeError(error) });
                skipped = true;
                break;
            }
            const res = await call(
                async () => {
                    const response = await fetch(url, { signal });
                    if (response.status === 429) {
                        const header = response.headers
                            .get("Retry-After")
                            ?.trim();
                        const seconds = Number(header);
                        const date =
                            header && !Number.isFinite(seconds)
                                ? Date.parse(header)
                                : NaN;
                        throw Object.assign(new Error("Dropbox rate limit"), {
                            status: 429,
                            retryAfter: Number.isFinite(seconds)
                                ? seconds
                                : Number.isFinite(date)
                                ? Math.max(0, (date - Date.now()) / 1000)
                                : 0,
                        });
                    }
                    return response;
                },
                retries,
                false,
            );
            if (!res.ok) {
                if (res.status >= 400 && res.status < 500) {
                    job.skipped.push({
                        name,
                        reason: `Dropbox không cho tải tệp này (${res.status})`,
                    });
                    skipped = true;
                    break;
                }
                throw new Error(`Dropbox trả lỗi ${res.status}.`);
            }
            bytes = collector();
            await readBytes(res, job, (chunk) => bytes.add(chunk), current);
            if (bytes.size === file.size) break;
            if (attempt === 0) job.received -= bytes.size;
        }
        if (skipped) continue;
        if (bytes.size !== file.size) {
            job.skipped.push({
                name,
                reason: "tải về không đủ, bấm cập nhật lại",
            });
            continue;
        }
        current();
        liveRoot();
        const snapshot = getSnapshot();
        const [fresh] = planDropboxUpdate(snapshot.records, job.parentID, [
            file,
        ]).fresh;
        if (!fresh) {
            job.skipped.push({ name, reason: "đã có" });
            continue;
        }
        if (fresh.recordId && isQueued(fresh.recordId)) {
            job.skipped.push({ name, reason: "đang tải lên" });
            continue;
        }
        const cut = file.path.lastIndexOf("/");
        const parent = ensure(cut < 0 ? "" : file.path.slice(0, cut));
        enqueue(
            job,
            parent,
            name,
            bytes,
            { root: job.parentID, path: file.path, size: file.size },
            fresh.recordId ? snapshot.byId.get(fresh.recordId) : undefined,
        );
        publish();
    }
}

async function run(job) {
    const assertCurrent = () => {
        if (!owns(job)) throw new Error("Import account changed");
    };
    assertCurrent();
    const { url } = await api.resolveDropbox(job.link);
    assertCurrent();
    const { signal } = job.abort;
    signal.throwIfAborted();
    const res = await fetch(url, { signal });
    assertCurrent();
    if (!res.ok) throw new Error(`Dropbox trả lỗi ${res.status}.`);
    const total = Number(res.headers.get("content-length")) || 0;
    const isFolder = FOLDER_LINK.test(job.link);
    const name = nameFrom(res, isFolder ? "Dropbox" : "dropbox-file");
    patch(job, {
        name: isFolder ? name.replace(/\.zip$/i, "") : name,
        total,
    });

    const deliver = (parentID, fileName, bytes, dropbox) => {
        const existing = sameFile(parentID, fileName, bytes.size);
        if (bytes.size > maxFile()) {
            job.skipped.push({
                name: fileName,
                reason: `quá giới hạn ${formatSize(maxFile())} của Telegram`,
            });
        } else if (existing?.file_id != null) {
            if (dropbox) mergeDropbox(existing, dropbox);
            job.skipped.push({ name: fileName, reason: "đã có" });
        } else if (existing && isQueued(existing.id)) {
            if (dropbox) mergeDropbox(existing, dropbox);
            job.skipped.push({ name: fileName, reason: "đang tải lên" });
        } else {
            // Dropbox may return different bytes: never reuse an encrypted nonce.
            enqueue(job, parentID, fileName, bytes, dropbox, existing);
        }
        publish();
    };

    let onBytes;
    let finish;
    if (isFolder) {
        const root = findFolder(getSnapshot().records, job.parentID, job.name);
        const rootDropbox = { link: job.link, asMedia: Boolean(job.asMedia) };
        if (root) mergeDropbox(root, rootDropbox);
        const rootId = root
            ? root.id
            : createFolder(job.name, job.parentID, { dropbox: rootDropbox }).id;
        const ensure = folderMaker(rootId);
        let current = null;
        const zip = new ZipReader({
            onEntry: ({ path, dir }) => {
                const clean = path.replace(/\/+$/, "");
                if (dir) {
                    if (clean) ensure(clean);
                    current = null;
                    return;
                }
                const cut = clean.lastIndexOf("/");
                current = {
                    parent: ensure(cut < 0 ? "" : clean.slice(0, cut)),
                    name: clean.slice(cut + 1),
                    path: clean,
                    bytes: collector(),
                };
            },
            onData: (bytes) => current?.bytes.add(bytes),
            onEntryEnd: () => {
                if (current?.name)
                    deliver(current.parent, current.name, current.bytes, {
                        root: rootId,
                        path: current.path,
                        size: current.bytes.size,
                    });
                current = null;
            },
        });
        onBytes = (chunk) => zip.push(chunk);
        finish = () => zip.end();
    } else {
        const bytes = collector();
        onBytes = (chunk) => bytes.add(chunk);
        finish = () => deliver(job.parentID, job.name, bytes);
    }

    // read without pausing: Dropbox drops a connection that stalls, and the
    // upload queue takes the files at its own pace
    await readBytes(res, job, onBytes, assertCurrent);
    finish();
    publish();
}
