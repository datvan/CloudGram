import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = (await readFile(new URL("./urlImportJobs.js", import.meta.url), "utf8")).replace(/^import .* from .*;\n/gm, "");
const prelude = `const useSyncExternalStore = () => {};
const createFolder = () => {}, getRecord = () => undefined, getSnapshot = () => ({ records: [] }), removeRecords = () => {};
const uploadScope = () => null, UPLOAD_OWNER = true, onClientChange = () => {};
const enqueueUpload = () => {}, cancelUploads = () => {}, retryUpload = () => {};
const isQueued = () => false, hasJob = () => false;
const downloadViaHelper = () => {}, listViaHelper = () => {}, probeUrlHelper = () => {};\n`;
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
        listViaHelper: async () => ({ name: "group", files: [{ id: "one", name: "alpha", size: 3 }] }),
        createFolder: (name, parent) => { const folder = { id: 9, type: "folder", name, parent }; state.records.push(folder); return folder; },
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
        folder_unsupported: "Chưa hỗ trợ thư mục con, thư mục trống hoặc quá 100 tệp.",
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

const folderList = { name: "group", files: [{ id: "a b", name: "alpha", size: 3 }, { id: "b", name: "beta", size: 3 }] };
const folderPage = "https://gofile.io/d/example";
const folderDownload = async ({ url, onInfo }) => {
    const name = url.endsWith("#b") ? "beta" : "alpha";
    onInfo({ name, size: 3 });
    return { file: { name, size: 3 }, dispose: async () => {} };
};

test("expands a folder in order and uploads both files", async () => {
    const { state, store, poll } = fixture({ listViaHelper: async () => folderList, downloadViaHelper: folderDownload });
    store.startUrlImport([folderPage], 5, { asMedia: true });
    await until(() => state.uploads.length === 1);
    const jobs = store.getJobs();
    assert.deepEqual(jobs.map((j) => j.link), [`${folderPage}#a%20b`, `${folderPage}#b`]);
    assert.deepEqual(jobs.map((j) => [j.name, j.total, j.parentID, j.asMedia]), [["alpha", 3, 9, true], ["beta", 3, 9, true]]);
    assert.notEqual(jobs[0].abort, jobs[1].abort);
    assert.equal(state.records.filter((r) => r.type === "folder").length, 1);
    state.records.find((r) => r.id === 42).file_id = "stored"; state.uploads[0].held = false; await poll();
    await until(() => state.uploads.length === 2);
    state.records.find((r) => r.id === 43).file_id = "stored"; state.uploads[1].held = false; await poll();
    assert.deepEqual(store.getJobs().map((j) => j.status), ["done", "done"]);
    assert.deepEqual(state.uploads.map((u) => u.options.parentID), [9, 9]);
});

test("reuses matching folder and skips existing files", async () => {
    const { state, store } = fixture({ listViaHelper: async () => folderList, downloadViaHelper: folderDownload });
    state.records.push({ id: 8, type: "folder", name: "group", parent: 5 }, { id: 11, type: "file", name: "alpha", size: 3, parent: 8, file_id: "stored" }, { id: 12, type: "file", name: "beta", size: 3, parent: 8, file_id: "stored" });
    store.startUrlImport([folderPage], 5);
    await until(() => store.getJobs().length === 2 && store.getJobs().every((j) => j.status === "skipped"));
    assert.deepEqual(store.getJobs().map((j) => j.parentID), [8, 8]);
    assert.equal(state.records.filter((r) => r.type === "folder").length, 1);
    assert.equal(state.uploads.length, 0);
});

test("cancel or account switch during listing prevents expansion", async () => {
    for (const action of ["cancel", "switch"]) {
        let resolveList;
        const { state, store } = fixture({ listViaHelper: () => new Promise((resolve) => { resolveList = resolve; }) });
        store.startUrlImport([folderPage], null);
        await until(() => !!resolveList);
        if (action === "cancel") store.cancelUrlImport(store.getJobs()[0].id);
        else { state.scope = {}; state.change(); }
        resolveList(folderList); await tick();
        assert.equal(state.records.length, 0);
        assert.equal(state.uploads.length, 0);
        assert.equal(store.getJobs().length, action === "cancel" ? 1 : 0);
        if (action === "cancel") assert.equal(status(store), "cancelled");
    }
});

test("listing failure retries listing, while file retry does not restart siblings", async () => {
    let lists = 0, failed = false;
    const { state, store, poll } = fixture({
        listViaHelper: async () => { if (++lists === 1) throw Object.assign(new Error("upstream"), { code: "upstream" }); return folderList; },
        downloadViaHelper: async (args) => { if (args.url.endsWith("#a%20b") && !failed) { failed = true; throw new Error("failed"); } return folderDownload(args); },
    });
    store.startUrlImport([folderPage], null);
    await until(() => status(store) === "error");
    store.retryUrlImport(store.getJobs()[0].id);
    await until(() => state.uploads.length === 1);
    assert.equal(status(store), "error");
    state.records.find((r) => r.id === 42).file_id = "stored"; state.uploads[0].held = false; await poll();
    await until(() => status(store, 1) === "done");
    store.retryUrlImport(store.getJobs()[0].id);
    await until(() => state.uploads.length === 2);
    state.records.find((r) => r.id === 43).file_id = "stored"; state.uploads[1].held = false; await poll();
    assert.deepEqual(store.getJobs().map((j) => j.status), ["done", "done"]);
    assert.equal(lists, 2);
});

test("single-file listing keeps the original link", async () => {
    let downloaded;
    const { state, store, poll } = fixture({ downloadViaHelper: async (args) => { downloaded = args.url; return folderDownload(args); } });
    store.startUrlImport([folderPage], null);
    await until(() => state.uploads.length === 1);
    assert.equal(downloaded, folderPage);
    assert.equal(store.getJobs().length, 1);
    state.records[0].file_id = "stored"; state.uploads[0].held = false; await poll();
    assert.equal(status(store), "done");
});

test("helper errors can be retried", async () => {
    let calls = 0; const { state, store, poll } = fixture({ probeUrlHelper: async () => ++calls === 1 ? "offline" : "ready" });
    store.startUrlImport(["a"], null); await until(() => status(store) === "error"); assert.equal(store.getJobs()[0].errorCode, "helper_missing");
    store.retryUrlImport(store.getJobs()[0].id); await until(() => state.uploads.length === 1);
    state.records[0].file_id = "stored"; state.uploads[0].held = false; await poll(); assert.equal(status(store), "done");
});
