import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { createHash, webcrypto } from "node:crypto";
import progressReducer from "../../src/redux/reducers/progressReducer.js";
import {
    batchProgress,
    queuedProgress,
    completedProgress,
    errorProgress,
    retryingProgress,
} from "../../src/redux/actions/progressAction.js";

const tick = () => new Promise(setImmediate);
function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}
async function harness(owner = true) {
    let scope = {},
        online = true,
        change,
        next = 0;
    const records = new Map(),
        calls = [],
        timers = [];
    const hash = deferred(),
        upload = deferred();
    let hashImpl = () => hash.promise,
        uploadImpl = () => upload.promise;
    let flushImpl = async () => {};
    let progress;
    const entries = new Map();
    const client = { deleteMessages: async () => calls.push("delete") };
    const source = (
        await readFile(
            new URL("../../src/utils/uploadQueue.js", import.meta.url),
            "utf8",
        )
    )
        .replace(/^import [\s\S]*?;\r?\n/gm, "")
        .replace(/\bexport default /g, "")
        .replace(/\bexport /g, "");
    const context = vm.createContext({
        console,
        AbortController,
        AbortSignal,
        DOMException,
        queueMicrotask,
        setTimeout: (fn) => {
            timers.push(fn);
            return 1;
        },
        clearTimeout() {},
        setInterval: () => 1,
        clearInterval() {},
        UPLOAD_OWNER: owner,
        FILE_ENCRYPTION: false,
        uploadScope: () => scope,
        uploadScopeSignal: () => new AbortController().signal,
        isMigrating: () => false,
        isOnline: () => online,
        getClient: () => client,
        onClientChange: (fn) => {
            change = fn;
        },
        helpers: { returnBigInt: BigInt },
        createFile: (row) => {
            const r = { ...row, id: String(++next) };
            records.set(r.id, r);
            return r;
        },
        getRecord: (id) => records.get(id),
        fileOps: {
            getByID: async (id) => records.get(id),
            setFileId: async (id, messageId, changes) => {
                Object.assign(records.get(id), changes, { file_id: messageId });
            },
        },
        flush: () => flushImpl(),
        Store: {
            dispatch: (action) => {
                progress = progressReducer(progress, action);
            },
        },
        batchProgress,
        queuedProgress,
        completedProgress,
        errorProgress,
        retryingProgress,
        logEntry: (id, entry) => entries.set(id, entry),
        patchEntry: (id, changes) =>
            entries.set(id, { ...entries.get(id), ...changes }),
        saveHandle() {},
        dropEntry() {},
        settleWrites: async () => {},
        hashBlob: (...args) => hashImpl(...args),
        uploadFile: (...args) => uploadImpl(...args),
        fromUpload: () => calls.push("storyboard"),
        isFinal: () => false,
        diag() {},
        diagRun: () => "test",
        diagStage() {},
        diagStageEnd() {},
    });
    const queue = vm.runInContext(
        `${source}\n;({enqueueUpload,enqueueTrackedUpload,cancelUploads,retryUpload,hasJob})`,
        context,
    );
    return {
        queue,
        hash,
        upload,
        calls,
        timers,
        records,
        entries,
        progress: () => progress,
        setHash: (fn) => {
            hashImpl = fn;
        },
        setUpload: (fn) => {
            uploadImpl = fn;
        },
        setFlush: (fn) => {
            flushImpl = fn;
        },
        switchScope: () => {
            scope = {};
            change(client);
        },
        setOnline: (value) => {
            online = value;
        },
    };
}
const file = { name: "x", size: 1, type: "" };
const result = { message: { id: 42 }, changes: {} };
for (const owner of [true, false]) {
    for (const stage of ["hash", "upload"]) {
        for (const action of ["cancel", "switch"]) {
            test(`${action} waits for ${stage} read, owner ${owner}`, async () => {
                const h = await harness(owner);
                const t = h.queue.enqueueTrackedUpload({ file });
                if (stage === "upload") {
                    h.hash.resolve("hash");
                    await tick();
                }
                let done = false;
                t.completion.then(() => {
                    done = true;
                });
                if (action === "cancel") t.cancel();
                else h.switchScope();
                await tick();
                assert.equal(done, false);
                if (stage === "hash") h.hash.resolve("hash");
                else h.upload.resolve(result);
                assert.equal(
                    await t.completion,
                    action === "cancel" ? "cancelled" : "scope-changed",
                );
                assert.equal(h.queue.hasJob(t.record.id), false);
                assert.deepEqual(
                    h.calls,
                    action === "cancel" && stage === "upload" ? ["delete"] : [],
                );
            });
        }
    }
    for (const action of ["cancel", "switch"]) {
        test(`${action} queued offline, owner ${owner}`, async () => {
            const h = await harness(owner);
            h.setOnline(false);
            const t = h.queue.enqueueTrackedUpload({ file });
            if (action === "cancel") t.cancel();
            else h.switchScope();
            assert.equal(
                await t.completion,
                action === "cancel" ? "cancelled" : "scope-changed",
            );
        });
    }
}
test("stored resolves once without storyboard", async () => {
    const h = await harness();
    const t = h.queue.enqueueTrackedUpload({ file });
    let count = 0;
    t.completion.then(() => count++);
    h.hash.resolve("hash");
    await tick();
    h.upload.resolve(result);
    assert.equal(await t.completion, "stored");
    await t.cancel();
    await tick();
    assert.equal(count, 1);
    assert.deepEqual(h.calls, []);
});
test("flush failure is save-failed", async () => {
    const h = await harness();
    h.setFlush(async () => {
        throw Error("flush");
    });
    const t = h.queue.enqueueTrackedUpload({ file });
    h.hash.resolve("hash");
    await tick();
    h.upload.resolve(result);
    assert.equal(await t.completion, "save-failed");
});
test("tracked upload failure is terminal; ordinary upload retries", async () => {
    const h = await harness();
    h.setHash(async () => "hash");
    h.setUpload(async () => {
        throw Error("upload");
    });
    const t = h.queue.enqueueTrackedUpload({ file });
    assert.equal(await t.completion, "failed");
    assert.equal(h.queue.hasJob(t.record.id), false);
    assert.equal(h.timers.length, 0);
    assert.equal(
        h.progress().activeProgress.find((row) => row.id === t.record.id)?.type,
        "ERROR",
    );
    assert.equal(
        h.progress().finished.some((row) => row.id === t.record.id),
        false,
    );
    const ordinary = h.queue.enqueueUpload({ file });
    await tick();
    assert.equal(h.queue.hasJob(ordinary.id), true);
    assert.equal(h.timers.length, 1);
});
test("synchronous enqueue rejection resolves failed", async () => {
    const h = await harness();
    const t = h.queue.enqueueTrackedUpload({ file: null });
    assert.equal(await t.completion, "failed");
});

const digest = async (blob) =>
    createHash("sha256")
        .update(Buffer.from(await blob.arrayBuffer()))
        .digest("hex");

test("resume compares the full source, including bytes outside fingerprint samples", async () => {
    const bytes = new Uint8Array(16 * 1024 * 1024);
    const original = new Blob([bytes]);
    bytes[1024 * 1024 + 1] = 1;
    const changed = new Blob([bytes]);
    const source = (
        await readFile(
            new URL("../../src/utils/uploadFile.js", import.meta.url),
            "utf8",
        )
    )
        .replace(/^import [\s\S]*?;\r?\n/gm, "")
        .replace(/\bexport default /g, "")
        .replace(/\bexport /g, "");
    const fingerprint = vm.runInNewContext(`${source}\n;fingerprint`, {
        crypto: webcrypto,
        CHUNK: 512 * 1024,
        turns: () => ({}),
    });
    assert.equal(await fingerprint(original), await fingerprint(changed));
    const originalHash = await digest(original);
    const changedHash = await digest(changed);
    assert.notEqual(originalHash, changedHash);
    for (const owner of [true, false]) {
        for (const mode of ["changed", "legacy", "same"]) {
            const h = await harness(owner);
            h.setHash(digest);
            const selected = mode === "changed" ? changed : original;
            let reused;
            const reached = deferred();
            h.setUpload(async (id, selectedFile, { resume }) => {
                reused = resume;
                reached.resolve();
                return { message: { id: 42 }, changes: {} };
            });
            const record = h.queue.enqueueUpload({
                file: selected,
                resume: {
                    encrypted: true,
                    ...(mode === "legacy"
                        ? {}
                        : { sourceSha256: originalHash }),
                    enc: { key: "old-key" },
                    name: "old-token.bin",
                    thumbRef: "old-thumb",
                    pieces: [{ id: 7, size: 1 }],
                    fileId: "123",
                    done: [0],
                },
            });
            await reached.promise;
            await tick();
            assert.equal(
                reused.sourceSha256,
                mode === "changed" ? changedHash : originalHash,
            );
            if (mode === "same") {
                assert.equal(reused.done.has(0), true);
                assert.equal(reused.fileId, 123n);
                assert.equal(reused.pieces[0].id, 7);
                assert.equal(reused.enc.key, "old-key");
                assert.equal(reused.name, "old-token.bin");
                assert.equal(h.calls.includes("delete"), false);
            } else {
                for (const field of [
                    "done",
                    "fileId",
                    "pieces",
                    "enc",
                    "name",
                    "thumbRef",
                ])
                    assert.equal(
                        reused[field],
                        undefined,
                        `${mode}: ${field} not reused`,
                    );
                assert.equal(h.calls.includes("delete"), true);
            }
            assert.equal(
                h.entries.get(record.id).resume.sourceSha256,
                reused.sourceSha256,
            );
        }
    }
});

test("recompressed photos never receive a source hash as their stored content hash", async () => {
    const h = await harness();
    h.setHash(async () => "source-hash");
    h.setUpload(async () => ({
        message: { id: 42 },
        changes: { sentAs: "photo" },
    }));
    // Observe the actual fields persisted for the consumer's drive record.
    const record = h.queue.enqueueUpload({ file, asMedia: true });
    await tick();
    const changes = h.records.get(record.id);
    assert.equal(changes.sha256, undefined);
});

test("unencrypted legacy upload tokens cannot reuse old parts", async () => {
    for (const owner of [true, false]) {
        const h = await harness(owner);
        h.setHash(async () => "new-source");
        const reached = deferred();
        h.setUpload(async (id, selected, { resume }) => {
            assert.equal(resume.encrypted, false);
            assert.equal(resume.fileId, undefined);
            assert.equal(resume.done, undefined);
            assert.equal(resume.pieces, undefined);
            assert.equal(resume.sourceSha256, "new-source");
            reached.resolve();
            return { message: { id: 42 }, changes: {} };
        });
        h.queue.enqueueUpload({
            file,
            resume: { encrypted: false, fileId: "123", done: [0] },
        });
        await reached.promise;
        await tick();
    }
});
