import { useSyncExternalStore } from "react";
import { createFolder, getRecord, getSnapshot, removeRecords } from "./drive";
import { uploadScope } from "./uploadLog";
import { UPLOAD_OWNER } from "../config/security";
import { onClientChange } from "./telegram";
import { cancelUploads, enqueueUpload, isQueued, hasJob, retryUpload } from "../utils/uploadQueue";
import { downloadViaHelper, listViaHelper, probeUrlHelper } from "./urlImport.js";

const messages = {
    helper_missing: "Không tìm thấy công cụ tải liên kết.",
    helper_outdated: "Công cụ tải liên kết đã cũ, hãy cập nhật.",
    unknown_size: "Không xác định được kích thước tệp.",
    NO_SPACE: "Không đủ dung lượng lưu tạm.",
    bad_url: "Liên kết không hợp lệ.",
    blocked_address: "Địa chỉ này không được phép tải.",
    not_found: "Không tìm thấy tệp.",
    not_a_file: "Trang này không phải liên kết tải xuống được hỗ trợ.",
    browser_missing: "Cần cài Chrome, Edge hoặc Brave trên máy tính này.",
    folder_unsupported: "Chưa hỗ trợ thư mục con, thư mục trống hoặc quá 100 tệp.",
    password_protected: "Không hỗ trợ liên kết có mật khẩu.",
    rate_limited: "Gofile đang giới hạn yêu cầu, hãy thử lại sau.",
    premium_required: "Gofile yêu cầu tài khoản Premium cho tệp này.",
    file_unavailable: "Tệp bị khóa hoặc máy chủ quá tải, hãy thử lại sau.",
    range_unsupported: "Máy chủ không hỗ trợ tải từng phần.",
    upstream: "Không thể tải tệp từ máy chủ nguồn.",
    size_changed: "Kích thước tệp đã thay đổi khi tải.",
    upload_failed: "Không thể lưu tệp tải lên, hãy thử lại.",
};
const active = (job) => ["waiting", "working", "uploading"].includes(job.status);
const defaults = { createFolder, getRecord, getSnapshot, removeRecords, uploadScope, owner: UPLOAD_OWNER, onClientChange, cancelUploads, enqueueUpload, isQueued, hasJob, retryUpload, downloadViaHelper, listViaHelper, probeUrlHelper, now: Date.now, pause: () => new Promise((resolve) => setTimeout(resolve, 1000)) };

export function createUrlImportStore(deps = {}) {
    const d = { ...defaults, ...deps };
    let jobs = [], nextId = 1, running = false;
    const listeners = new Set();
    const owns = (job) => !d.owner || (job.scope !== null && job.scope === d.uploadScope());
    const publish = () => { jobs = [...jobs]; for (const listener of listeners) listener(); };
    const patch = (job, changes) => { Object.assign(job, changes); publish(); };
    const dispose = async (job) => {
        const saved = job.saved;
        job.saved = null;
        if (saved) await saved.dispose();
    };
    const stop = (job, removePlaceholder = false) => {
        job.abort.abort();
        const held = job.recordId != null && d.hasJob(job.recordId);
        const failed = (job.status === "error" && job.errorCode === "upload_failed") || (held && !d.isQueued(job.recordId));
        const record = removePlaceholder && held && job.enqueued && owns(job) && d.getRecord(job.recordId);
        if (held) d.cancelUploads([job.recordId]);
        if (record && !record.file_id) void d.removeRecords([job.recordId]);
        if (!held || failed) void dispose(job);
        else void (async () => {
            while (d.hasJob(job.recordId)) await d.pause();
            await dispose(job);
        })();
    };
    d.onClientChange(() => {
        if (!d.owner) return;
        for (const job of jobs) if (!owns(job)) stop(job);
        jobs = jobs.filter(owns);
        publish();
    });
    const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
    const getJobs = () => jobs;
    const current = (job) => owns(job) && !job.abort.signal.aborted && jobs.includes(job);
    const assertCurrent = (job) => { if (!current(job)) throw Object.assign(new Error("aborted"), { name: "AbortError" }); };

    async function run(job) {
        try {
            if (!job.saved) {
                patch(job, { status: "working" });
                const probe = await d.probeUrlHelper({}, job.link);
                assertCurrent(job);
                if (probe !== "ready") throw Object.assign(new Error(probe), { code: probe === "outdated" ? "helper_outdated" : "helper_missing" });
                let page;
                try { page = new URL(job.link); } catch { /* Let the helper handle invalid links. */ }
                if (page?.hostname === "gofile.io" && !page.hash && !job.link.includes("#")) {
                    const list = await d.listViaHelper({ url: job.link, signal: job.abort.signal });
                    assertCurrent(job);
                    if (list.files.length > 1) {
                        const folder = d.getSnapshot().records.find((r) => r.type === "folder" && !r.trashedAt && r.name === list.name && (r.parent ?? null) === (job.parentID ?? null)) || d.createFolder(list.name, job.parentID);
                        const base = `https://gofile.io${page.pathname}`;
                        const children = list.files.map((file) => ({
                            id: nextId++, link: `${base}#${encodeURIComponent(file.id)}`, name: file.name, total: file.size,
                            parentID: folder.id, asMedia: job.asMedia, scope: job.scope, status: "waiting", received: 0,
                            error: "", errorCode: "", abort: new AbortController(), saved: null,
                        }));
                        jobs.splice(jobs.indexOf(job), 1, ...children);
                        publish();
                        return;
                    }
                }
                let lastProgress = -Infinity;
                const saved = await d.downloadViaHelper({
                    url: job.link, signal: job.abort.signal,
                    onInfo: ({ name, size }) => {
                        assertCurrent(job);
                        patch(job, { name, total: size });
                        const records = d.getSnapshot().records.filter((r) => r.type === "file" && !r.trashedAt && (r.parent ?? null) === (job.parentID ?? null) && r.name === name && r.size === size);
                        if (records.some((r) => r.file_id || d.hasJob(r.id))) {
                            patch(job, { status: "skipped" });
                            throw Object.assign(new Error("skipped"), { code: "skipped" });
                        }
                        job.recordId = records.find((r) => !d.hasJob(r.id))?.id;
                    },
                    onProgress: (received, total) => {
                        if (!current(job)) return;
                        job.received = received; job.total = total;
                        const now = d.now();
                        if (now - lastProgress >= 250) { lastProgress = now; publish(); }
                    },
                });
                job.saved = saved;
                if (!current(job)) { await dispose(job); return; }
            }
            assertCurrent(job);
            patch(job, { status: "uploading" });
            assertCurrent(job);
            const record = d.enqueueUpload({ file: job.saved.file, parentID: job.parentID, name: job.name, asMedia: job.asMedia, recordId: job.recordId });
            if (!record) throw Object.assign(new Error("upload_failed"), { code: "upload_failed" });
            job.recordId = record.id;
            job.enqueued = true;
            await new Promise((resolve) => {
                let released = false;
                const release = () => { if (!released) { released = true; resolve(); } };
                const watch = async () => {
                    while (current(job)) {
                        const fresh = d.getRecord(job.recordId);
                        const held = d.hasJob(job.recordId);
                        if (!fresh || fresh.trashedAt || (!held && !fresh.file_id)) {
                            if (held) stop(job);
                            else await dispose(job);
                            if (jobs.includes(job)) patch(job, { status: "cancelled" });
                            release(); return;
                        }
                        if (fresh.file_id && !held) {
                            await dispose(job);
                            if (current(job)) patch(job, { status: "done" });
                            release(); return;
                        }
                        if (fresh.file_id) { await d.pause(); continue; }
                        const queued = d.isQueued(job.recordId);
                        if (!queued && job.status !== "error") {
                            patch(job, { status: "error", errorCode: "upload_failed", error: messages.upload_failed });
                            release();
                        } else if (queued && job.status === "error") {
                            patch(job, { status: "uploading", errorCode: "", error: "" });
                        }
                        await d.pause();
                    }
                    release();
                };
                void watch();
            });
        } catch (error) {
            if (!current(job) || job.status === "skipped") return;
            const code = error?.code || "upstream";
            patch(job, { status: "error", errorCode: code, error: messages[code] || messages.upstream });
        }
    }
    async function pump() {
        if (running) return;
        running = true;
        try {
            for (;;) {
                const job = jobs.find((j) => j.status === "waiting");
                if (!job) break;
                await run(job);
            }
        } finally { running = false; }
    }
    function startUrlImport(links, parentID, { asMedia = false } = {}) {
        const scope = d.uploadScope();
        if (d.owner && !scope) return;
        for (const link of links) jobs.push({ id: nextId++, link: link.trim(), name: "", parentID, asMedia, status: "waiting", received: 0, total: 0, error: "", errorCode: "", scope, abort: new AbortController(), saved: null });
        publish(); void pump();
    }
    function cancelUrlImport(id) {
        const job = jobs.find((j) => j.id === id);
        if (!job || !active(job)) return;
        stop(job, true); patch(job, { status: "cancelled" });
    }
    function retryUrlImport(id) {
        const job = jobs.find((j) => j.id === id);
        if (!job || job.status !== "error" || !owns(job)) return;
        if (job.saved && job.recordId != null && d.hasJob(job.recordId)) {
            d.retryUpload(job.recordId);
            patch(job, { status: "uploading", error: "", errorCode: "" });
        } else {
            job.abort = new AbortController();
            patch(job, { status: "waiting", error: "", errorCode: "", received: 0, total: 0 });
            void pump();
        }
    }
    function clearFinishedUrl() {
        for (const job of jobs) if (!active(job)) stop(job, job.status === "error" && job.errorCode === "upload_failed");
        jobs = jobs.filter(active); publish();
    }
    return { startUrlImport, cancelUrlImport, retryUrlImport, clearFinishedUrl, useUrlJobs: () => useSyncExternalStore(subscribe, getJobs), urlImportsBusy: () => jobs.some(active), subscribe, getJobs };
}

const store = createUrlImportStore();
export const { startUrlImport, cancelUrlImport, retryUrlImport, clearFinishedUrl, useUrlJobs, urlImportsBusy } = store;
