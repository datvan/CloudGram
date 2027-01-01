import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// The browser services depend on Vite; replace their imports with injectable doubles.
const source = (await readFile(new URL("./urlImportJobs.js", import.meta.url), "utf8"))
    .replace(/^import .* from .*;\n/gm, "");
const prelude = `const useSyncExternalStore = () => {};
const getSnapshot = () => ({ records: [] });
const uploadScope = () => null, entryOf = () => undefined;
const UPLOAD_OWNER = true;
const onClientChange = () => {};
const enqueueTrackedUpload = () => {};
const isQueued = () => false, hasJob = () => false;
const downloadViaHelper = () => {}, probeUrlHelper = () => {};\n`;
const { createUrlImportStore } = await import(`data:text/javascript,${encodeURIComponent(prelude + source)}`);
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise((resolve) => globalThis.setImmediate(resolve));
async function until(predicate) { for (let i = 0; i < 100 && !predicate(); i++) await tick(); assert.ok(predicate(), "operation did not finish"); }
function fixture(overrides = {}) {
    const state = { scope: {}, records: [], downloads: 0, uploads: [], disposed: 0, events: [] };
    const deps = {
        owner: true, uploadScope: () => state.scope, onClientChange: (fn) => { state.change = fn; },
        getSnapshot: () => ({ records: state.records }), isQueued: () => false, hasJob: () => false,
        probeUrlHelper: async () => "ready",
        downloadViaHelper: async ({ url, onInfo }) => { state.downloads++; state.events.push(`download:${url}`); onInfo({ name: `${url}.txt`, size: 3 }); return { file: { name: `${url}.txt`, size: 3 }, dispose: async () => { state.disposed++; } }; },
        enqueueTrackedUpload: (options) => { const pending = deferred(); const upload = { options, record: { id: 42 }, completion: pending.promise, resolve: pending.resolve, cancel() { pending.resolve("cancelled"); } }; state.uploads.push(upload); state.events.push(`upload:${options.name}`); return upload; },
        ...overrides,
    };
    const store = createUrlImportStore(deps);
    return { state, store };
}
const status = (store, index = 0) => store.getJobs()[index]?.status;

test("offline and outdated helper errors", async () => {
    for (const [probe, code] of [["offline", "helper_missing"], ["outdated", "helper_outdated"]]) {
        const { store, state } = fixture({ probeUrlHelper: async () => probe });
        store.startUrlImport(["a"], null); await until(() => status(store) === "error");
        assert.equal(store.getJobs()[0].errorCode, code); assert.ok(store.getJobs()[0].error); assert.equal(state.downloads, 0);
    }
});

test("saved and queued duplicates skip before bytes are downloaded", async () => {
    for (const record of [{ file_id: "123" }, { queued: true }]) {
        let bytes = 0;
        const { store, state } = fixture({ isQueued: () => !!record.queued, downloadViaHelper: async ({ onInfo }) => { onInfo({ name: "a.txt", size: 3 }); bytes++; } });
        state.records.push({ type: "file", parent: null, name: "a.txt", size: 3, id: 1, ...record });
        store.startUrlImport(["a"], null); await until(() => status(store) === "skipped");
        assert.equal(bytes, 0); assert.equal(state.uploads.length, 0);
    }
});

test("success disposes and reuses unfinished record", async () => {
    const { store, state } = fixture();
    state.records.push({ type: "file", name: "a.txt", size: 3, id: 7 });
    store.startUrlImport(["a"], null, { asMedia: true }); await until(() => state.uploads.length === 1);
    assert.equal(state.uploads[0].options.recordId, 7); assert.equal(state.uploads[0].options.asMedia, true);
    state.uploads[0].resolve("stored"); await until(() => status(store) === "done"); assert.equal(state.disposed, 1);
});

test("failed upload keeps file and retry uploads it without downloading", async () => {
    const resume = { slices: [1] };
    const { store, state } = fixture({ entryOf: (id) => id === 42 ? { resume } : undefined }); store.startUrlImport(["a"], null);
    await until(() => state.uploads.length === 1); assert.equal("resume" in state.uploads[0].options, false); state.uploads[0].resolve("failed"); await until(() => status(store) === "error");
    assert.equal(state.disposed, 0); store.retryUrlImport(store.getJobs()[0].id);
    await until(() => state.uploads.length === 2); assert.equal(state.downloads, 1); assert.equal(state.uploads[1].options.recordId, 42);
    assert.equal(state.uploads[1].options.file, state.uploads[0].options.file);
    assert.equal(state.uploads[1].options.resume, resume);
    state.uploads[1].resolve("stored"); await until(() => status(store) === "done"); assert.equal(state.disposed, 1);
});

test("cancel during download and upload", async () => {
    const download = deferred(); let signal;
    const a = fixture({ downloadViaHelper: ({ signal: s }) => { signal = s; return download.promise; } });
    a.store.startUrlImport(["a"], null); await until(() => !!signal); a.store.cancelUrlImport(a.store.getJobs()[0].id);
    assert.equal(signal.aborted, true); download.resolve({ file: {}, dispose: async () => { a.state.disposed++; } });
    await until(() => a.state.disposed === 1); assert.equal(status(a.store), "cancelled"); assert.equal(a.state.uploads.length, 0);
    const b = fixture(); b.store.startUrlImport(["b"], null); await until(() => b.state.uploads.length === 1);
    b.store.cancelUrlImport(b.store.getJobs()[0].id); await until(() => b.state.disposed === 1); assert.equal(status(b.store), "cancelled");
});

test("account switch drops job and never enqueues", async () => {
    const download = deferred(); let signal;
    const { store, state } = fixture({ downloadViaHelper: ({ signal: s }) => { signal = s; return download.promise; } });
    store.startUrlImport(["a"], null); await until(() => !!signal); state.scope = {}; state.change();
    assert.equal(signal.aborted, true); assert.equal(store.getJobs().length, 0);
    download.resolve({ file: {}, dispose: async () => { state.disposed++; } });
    await until(() => state.disposed === 1); assert.equal(state.uploads.length, 0);
});

test("downloads and uploads are strictly serial", async () => {
    const { store, state } = fixture(); store.startUrlImport(["a", "b"], null);
    await until(() => state.uploads.length === 1); assert.deepEqual(state.events, ["download:a", "upload:a.txt"]);
    state.uploads[0].resolve("stored"); await until(() => state.uploads.length === 2);
    assert.deepEqual(state.events, ["download:a", "upload:a.txt", "download:b", "upload:b.txt"]);
    state.uploads[1].resolve("stored"); await until(() => status(store, 1) === "done");
});

test("clear finished disposes retained file and download errors retry", async () => {
    let calls = 0;
    const a = fixture({ downloadViaHelper: async ({ onInfo }) => { if (++calls === 1) throw Object.assign(new Error(), { code: "bad_url" }); onInfo({ name: "a.txt", size: 3 }); return { file: {}, dispose: async () => {} }; } });
    a.store.startUrlImport(["a"], null); await until(() => status(a.store) === "error"); assert.equal(a.store.getJobs()[0].errorCode, "bad_url");
    a.store.retryUrlImport(a.store.getJobs()[0].id); await until(() => a.state.uploads.length === 1); assert.equal(calls, 2); a.state.uploads[0].resolve("stored"); await until(() => status(a.store) === "done");
    const b = fixture(); b.store.startUrlImport(["b"], null); await until(() => b.state.uploads.length === 1); b.state.uploads[0].resolve("failed"); await until(() => status(b.store) === "error"); b.store.clearFinishedUrl(); await until(() => b.state.disposed === 1); assert.equal(b.store.getJobs().length, 0);
});
