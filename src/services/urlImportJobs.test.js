import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = (await readFile(new URL("./urlImportJobs.js", import.meta.url), "utf8")).replace(/^import .* from .*;\n/gm, "");
const prelude = `const useSyncExternalStore = () => {};
const getRecord = () => undefined, getSnapshot = () => ({ records: [] }), removeRecords = () => {};
const uploadScope = () => null, UPLOAD_OWNER = true, onClientChange = () => {};
const enqueueUpload = () => {}, cancelUploads = () => {}, retryUpload = () => {};
const isQueued = () => false, hasJob = () => false;
const downloadViaHelper = () => {}, probeUrlHelper = () => {};\n`;
const { createUrlImportStore } = await import(`data:text/javascript,${encodeURIComponent(prelude + source)}`);
const tick = () => new Promise((resolve) => globalThis.setImmediate(resolve));
async function until(predicate) { for (let i = 0; i < 100 && !predicate(); i++) await tick(); assert.ok(predicate(), "operation did not finish"); }
function fixture(overrides = {}) {
    const state = { scope: {}, records: [], uploads: [], disposed: 0, downloads: 0, cancelled: [], removed: [], polls: [] };
    const deps = {
        owner: true, uploadScope: () => state.scope, onClientChange: (fn) => { state.change = fn; },
        getSnapshot: () => ({ records: state.records }), getRecord: (id) => state.records.find((r) => r.id === id),
        hasJob: (id) => !!state.uploads.find((u) => u.id === id && u.held),
        isQueued: (id) => !!state.uploads.find((u) => u.id === id && u.held && !u.failed),
        pause: () => new Promise((resolve) => state.polls.push(resolve)),
        probeUrlHelper: async () => "ready",
        downloadViaHelper: async ({ url, onInfo }) => { state.downloads++; onInfo({ name: `${url}.txt`, size: 3 }); return { file: { name: `${url}.txt`, size: 3 }, dispose: async () => { state.disposed++; } }; },
        enqueueUpload: (options) => {
            const record = state.records.find((r) => r.id === options.recordId) || { id: state.uploads.length + 42, type: "file", name: options.name, size: 3 };
            if (!state.records.includes(record)) state.records.push(record);
            state.uploads.push({ id: record.id, options, held: true, failed: false }); return record;
        },
        cancelUploads: (ids) => { state.cancelled.push(...ids); },
        removeRecords: (ids) => { state.removed.push(...ids); },
        retryUpload: (id) => { state.uploads.find((u) => u.id === id).failed = false; },
        ...overrides,
    };
    const store = createUrlImportStore(deps);
    const poll = async () => { state.polls.splice(0).forEach((resolve) => resolve()); await tick(); };
    return { state, store, poll };
}
const status = (store, index = 0) => store.getJobs()[index]?.status;

test("stored upload disposes and reuses an unfinished record", async () => {
    const { state, store, poll } = fixture(); state.records.push({ id: 7, type: "file", name: "a.txt", size: 3 });
    store.startUrlImport(["a"], null, { asMedia: true }); await until(() => state.uploads.length === 1);
    assert.equal(state.uploads[0].options.recordId, 7); assert.equal(state.uploads[0].options.asMedia, true);
    state.records[0].file_id = "stored"; state.uploads[0].held = false; await poll();
    assert.equal(status(store), "done"); assert.equal(state.disposed, 1);
});

test("failed upload follows transfer panel retry and disposes on success", async () => {
    const { state, store, poll } = fixture(); store.startUrlImport(["a"], null);
    await until(() => state.uploads.length === 1); state.uploads[0].failed = true; await poll();
    assert.equal(status(store), "error"); assert.equal(store.getJobs()[0].errorCode, "upload_failed"); assert.equal(state.disposed, 0);
    state.uploads[0].failed = false; await poll(); assert.equal(status(store), "uploading");
    state.records[0].file_id = "stored"; state.uploads[0].held = false; await poll();
    assert.equal(status(store), "done"); assert.equal(state.disposed, 1); assert.equal(state.downloads, 1);
});

test("dialog retry uses the existing queue job", async () => {
    const { state, store, poll } = fixture(); store.startUrlImport(["a"], null);
    await until(() => state.uploads.length === 1); state.uploads[0].failed = true; await poll();
    store.retryUrlImport(store.getJobs()[0].id); assert.equal(status(store), "uploading"); assert.equal(state.uploads[0].failed, false);
    state.records[0].file_id = "stored"; state.uploads[0].held = false; await poll(); assert.equal(status(store), "done");
});

test("cancel in flight waits for queue release and does not block the next import", async () => {
    const { state, store, poll } = fixture(); store.startUrlImport(["a", "b"], null);
    await until(() => state.uploads.length === 1); store.cancelUrlImport(store.getJobs()[0].id);
    assert.deepEqual(state.cancelled, [42]); assert.deepEqual(state.removed, [42]); assert.equal(state.disposed, 0); assert.equal(status(store), "cancelled");
    await poll(); await until(() => state.uploads.length === 2); assert.equal(state.disposed, 0);
    state.uploads[0].held = false; await poll(); assert.equal(state.disposed, 1);
    state.uploads[1].held = false; state.records[1].file_id = "stored"; await poll(); assert.equal(status(store, 1), "done");
});

test("failed duplicate is skipped without downloading bytes or creating a record", async () => {
    const { state, store, poll } = fixture(); store.startUrlImport(["a"], null);
    await until(() => state.uploads.length === 1); state.uploads[0].failed = true; await poll();
    store.startUrlImport(["a"], null); await until(() => status(store, 1) === "skipped");
    assert.equal(state.uploads.length, 1); assert.equal(state.records.length, 1);
    store.clearFinishedUrl(); assert.deepEqual(state.cancelled, [42]); assert.deepEqual(state.removed, [42]); assert.equal(state.disposed, 1);
});

test("externally cancelled failed jobs dispose despite remaining in the queue", async () => {
    for (const action of ["gone", "trashed", "clear"]) {
        const { state, store, poll } = fixture();
        store.startUrlImport(["a"], null);
        await until(() => state.uploads.length === 1);
        state.uploads[0].failed = true;
        await poll();
        assert.equal(status(store), "error");
        // cancelUploads removes failed status but retains the queue job.
        state.uploads[0].failed = false;
        if (action === "gone") state.records.length = 0;
        if (action === "trashed") state.records[0].trashedAt = 1;
        if (action === "clear") store.clearFinishedUrl();
        else await poll();
        assert.equal(state.uploads[0].held, true);
        assert.equal(state.disposed, 1);
        if (action !== "clear") assert.equal(status(store), "cancelled");
    }
});

test("missing record cancels and waits for in-flight queue release", async () => {
    const { state, store, poll } = fixture(); store.startUrlImport(["a"], null);
    await until(() => state.uploads.length === 1); state.records.length = 0; await poll();
    assert.equal(status(store), "cancelled"); assert.deepEqual(state.cancelled, [42]); assert.equal(state.disposed, 0);
    state.uploads[0].held = false; await poll(); assert.equal(state.disposed, 1);
});

test("account changes never remove upload records", async () => {
    for (const scope of [null, {}]) {
        const { state, store } = fixture(); store.startUrlImport(["a"], null);
        await until(() => state.uploads.length === 1);
        state.scope = scope; state.change();
        assert.deepEqual(state.cancelled, [42]); assert.deepEqual(state.removed, []);
    }
});

test("cancel and clear preserve stored records", async () => {
    for (const action of ["cancel", "clear"]) {
        const { state, store, poll } = fixture(); store.startUrlImport(["a"], null);
        await until(() => state.uploads.length === 1);
        if (action === "clear") { state.uploads[0].failed = true; await poll(); }
        state.records[0].file_id = "stored";
        if (action === "cancel") store.cancelUrlImport(store.getJobs()[0].id);
        else store.clearFinishedUrl();
        assert.deepEqual(state.removed, []);
    }
});

test("cancel does not remove a record the job did not enqueue", async () => {
    const { state, store } = fixture({
        downloadViaHelper: async ({ onInfo, signal }) => {
            onInfo({ name: "a.txt", size: 3 });
            await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
            throw Object.assign(new Error("aborted"), { name: "AbortError" });
        },
    });
    state.records.push({ id: 7, type: "file", name: "a.txt", size: 3 });
    store.startUrlImport(["a"], null); await until(() => store.getJobs()[0].recordId === 7);
    state.uploads.push({ id: 7, held: true });
    store.cancelUrlImport(store.getJobs()[0].id);
    assert.deepEqual(state.removed, []);
});

test("probes the job link and shows Gofile helper errors", async () => {
    const messages = {
        browser_missing: "Cần cài Chrome, Edge hoặc Brave trên máy tính này.",
        folder_unsupported: "Chỉ hỗ trợ một tệp hoặc thư mục chứa đúng một tệp.",
        password_protected: "Không hỗ trợ liên kết có mật khẩu.",
        rate_limited: "Gofile đang giới hạn yêu cầu, hãy thử lại sau.",
        premium_required: "Gofile yêu cầu tài khoản Premium cho tệp này.",
        file_unavailable: "Tệp bị khóa hoặc máy chủ quá tải, hãy thử lại sau.",
    };
    for (const [code, message] of Object.entries(messages)) {
        let probed;
        const { store } = fixture({
            probeUrlHelper: async (_deps, url) => { probed = url; return "ready"; },
            downloadViaHelper: async () => { throw Object.assign(new Error(code), { code }); },
        });
        store.startUrlImport(["https://gofile.io/d/id"], null);
        await until(() => status(store) === "error");
        assert.equal(probed, "https://gofile.io/d/id");
        assert.equal(store.getJobs()[0].errorCode, code);
        assert.equal(store.getJobs()[0].error, message);
    }
});

test("helper errors can be retried", async () => {
    let calls = 0; const { state, store, poll } = fixture({ probeUrlHelper: async () => ++calls === 1 ? "offline" : "ready" });
    store.startUrlImport(["a"], null); await until(() => status(store) === "error"); assert.equal(store.getJobs()[0].errorCode, "helper_missing");
    store.retryUrlImport(store.getJobs()[0].id); await until(() => state.uploads.length === 1);
    state.records[0].file_id = "stored"; state.uploads[0].held = false; await poll(); assert.equal(status(store), "done");
});
