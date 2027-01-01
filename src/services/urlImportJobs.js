import { useSyncExternalStore } from "react";
import { getSnapshot } from "./drive";
import { entryOf, uploadScope } from "./uploadLog";
import { UPLOAD_OWNER } from "../config/security";
import { onClientChange } from "./telegram";
import { enqueueTrackedUpload, isQueued, hasJob } from "../utils/uploadQueue";
import { downloadViaHelper, probeUrlHelper } from "./urlImport.js";

const messages = {
    helper_missing: "Không tìm thấy công cụ tải liên kết.",
    helper_outdated: "Công cụ tải liên kết đã cũ, hãy cập nhật.",
    unknown_size: "Không xác định được kích thước tệp.",
    NO_SPACE: "Không đủ dung lượng lưu tạm.",
    bad_url: "Liên kết không hợp lệ.",
    blocked_address: "Địa chỉ này không được phép tải.",
    not_found: "Không tìm thấy tệp.",
    not_a_file: "Trang này không phải liên kết tải xuống được hỗ trợ.",
    range_unsupported: "Máy chủ không hỗ trợ tải từng phần.",
    upstream: "Không thể tải tệp từ máy chủ nguồn.",
    size_changed: "Kích thước tệp đã thay đổi khi tải.",
    upload_failed: "Không thể lưu tệp tải lên, hãy thử lại.",
};
const active = (job) => ["waiting", "working", "uploading"].includes(job.status);
const defaults = { getSnapshot, uploadScope, entryOf, owner: UPLOAD_OWNER, onClientChange, enqueueTrackedUpload, isQueued, hasJob, downloadViaHelper, probeUrlHelper, now: Date.now };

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
    const stop = (job) => {
        job.abort.abort();
        job.upload?.cancel();
        void dispose(job);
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
                const probe = await d.probeUrlHelper();
                assertCurrent(job);
                if (probe !== "ready") throw Object.assign(new Error(probe), { code: probe === "outdated" ? "helper_outdated" : "helper_missing" });
                let lastProgress = -Infinity;
                const saved = await d.downloadViaHelper({
                    url: job.link, signal: job.abort.signal,
                    onInfo: ({ name, size }) => {
                        assertCurrent(job);
                        patch(job, { name, total: size });
                        const records = d.getSnapshot().records.filter((r) => r.type === "file" && !r.trashedAt && (r.parent ?? null) === (job.parentID ?? null) && r.name === name && r.size === size);
                        if (records.some((r) => r.file_id || d.isQueued(r.id))) {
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
            const upload = d.enqueueTrackedUpload({ file: job.saved.file, parentID: job.parentID, name: job.name, asMedia: job.asMedia, recordId: job.recordId, ...(job.retryUpload ? { resume: d.entryOf(job.recordId)?.resume } : {}) });
            job.retryUpload = false;
            job.upload = upload;
            job.recordId = upload.record?.id ?? job.recordId;
            const outcome = await upload.completion;
            job.upload = null;
            if (!current(job)) { await dispose(job); return; }
            if (outcome === "stored") {
                await dispose(job);
                if (current(job)) patch(job, { status: "done" });
            } else patch(job, { status: "error", errorCode: "upload_failed", error: messages.upload_failed });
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
        stop(job); patch(job, { status: "cancelled" });
    }
    function retryUrlImport(id) {
        const job = jobs.find((j) => j.id === id);
        if (!job || job.status !== "error" || !owns(job)) return;
        job.abort = new AbortController();
        job.retryUpload = !!job.saved;
        patch(job, { status: "waiting", error: "", errorCode: "", ...(job.saved ? {} : { received: 0, total: 0 }) });
        void pump();
    }
    function clearFinishedUrl() {
        for (const job of jobs) if (!active(job)) void dispose(job);
        jobs = jobs.filter(active); publish();
    }
    return { startUrlImport, cancelUrlImport, retryUrlImport, clearFinishedUrl, useUrlJobs: () => useSyncExternalStore(subscribe, getJobs), urlImportsBusy: () => jobs.some(active), subscribe, getJobs };
}

const store = createUrlImportStore();
export const { startUrlImport, cancelUrlImport, retryUrlImport, clearFinishedUrl, useUrlJobs, urlImportsBusy } = store;
