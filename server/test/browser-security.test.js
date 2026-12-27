// Module dependencies are replaced only at browser/Telegram/storage boundaries.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { createHash } from "node:crypto";

import { partsOf } from "../../src/utils/partGroup.js";
import {
    FREE_MAX,
    PREMIUM_MAX,
    maxFileBytes,
    messagesOf,
    pieceName,
    splitSizes,
} from "../../src/utils/splitPlan.js";

async function load(path, globals, exports) {
    const treeStore = path.endsWith("/drive.js")
        ? await readFile(
              new URL("../../src/services/treeStore.js", import.meta.url),
              "utf8",
          )
        : "";
    const source = (
        treeStore +
        "\n" +
        (await readFile(new URL(path, import.meta.url), "utf8"))
    )
        .replace(/^import [\s\S]*?;\r?\n/gm, "")
        .replace(/\bexport default /g, "")
        .replace(/\bexport /g, "");
    const context = vm.createContext({
        console,
        FILE_ENCRYPTION: false,
        DIAG_LOG: false,
        treeStats() {},
        setThumbKey() {},
        URL,
        Response,
        AbortController,
        AbortSignal,
        uploadScopeSignal: () => new AbortController().signal,
        hashBlob: async () => "a".repeat(64),
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        queueMicrotask,
        swallow: (_site, fallback) => () => fallback,
        batch: (fn) => fn(),
        ...globals,
    });
    return vm.runInContext(`${source}\n;({${exports.join(",")}})`, context);
}

test("queue hashes original bytes in six slots and persists only untransformed results", async () => {
    const scope = {};
    const scopeController = new AbortController();
    const records = new Map();
    const pending = [];
    const sent = [];
    const logs = [];
    let next = 0;
    const queue = await load(
        "../../src/utils/uploadQueue.js",
        {
            UPLOAD_OWNER: true,
            uploadScope: () => scope,
            uploadScopeSignal: () => scopeController.signal,
            isMigrating: () => false,
            isOnline: () => true,
            getClient: () => ({}),
            onClientChange() {},
            helpers: {},
            createFile: (row) => {
                const record = { ...row, id: String(++next) };
                records.set(record.id, record);
                return record;
            },
            getRecord: (id) => records.get(id),
            fileOps: {
                getByID: async (id) => records.get(id),
                setFileId: async (id, file_id, extra) =>
                    Object.assign(records.get(id), extra, { file_id }),
            },
            flush: async () => {},
            Store: { dispatch() {} },
            batchProgress() {},
            queuedProgress() {},
            completedProgress() {},
            logEntry: (_id, entry) => logs.push(entry),
            patchEntry: (_id, entry) => logs.push(entry),
            saveHandle() {},
            dropEntry() {},
            settleWrites: async () => {},
            fromUpload() {},
            hashBlob: (file, { signal }) =>
                new Promise((resolve, reject) => {
                    signal.addEventListener(
                        "abort",
                        () => reject(new Error("aborted")),
                        { once: true },
                    );
                    pending.push(() =>
                        resolve(
                            createHash("sha256")
                                .update(file.bytes)
                                .digest("hex"),
                        ),
                    );
                }),
            uploadFile: async (id, file) => {
                sent.push(id);
                return {
                    message: { id: Number(id) },
                    changes: { sentAs: file.photo ? "photo" : "file" },
                };
            },
            sentChanges: (_message, kind) => ({ sentAs: kind }),
        },
        ["enqueueUpload", "adoptMessage", "queuedCount"],
    );
    const files = ["aa", "bb", "cc", "dd", "ee", "ff", "gg"].map(
        (bytes, i) => ({
            name: bytes,
            size: bytes.length,
            bytes,
            photo: i === 1,
        }),
    );
    const rows = files.map((file, i) =>
        queue.enqueueUpload({
            file,
            ...(i === 2 ? { resume: { done: [] } } : {}),
        }),
    );
    assert.equal(pending.length, 6);
    assert.equal(sent.length, 0);
    pending.shift()();
    await new Promise(setImmediate);
    assert.equal(pending.length, 6);
    while (pending.length) pending.shift()();
    await new Promise(setImmediate);
    assert.equal(sent.length, 7);
    assert.equal(
        rows[0].sha256,
        createHash("sha256").update("aa").digest("hex"),
    );
    assert.equal(rows[0].hashedSize, 2);
    assert.equal(rows[1].sha256, undefined);
    assert.equal(
        rows[2].sha256,
        createHash("sha256").update("cc").digest("hex"),
    );
    assert.notEqual(rows[0].sha256, rows[2].sha256);
    assert.equal(
        logs.some((entry) => entry.resume?.sourceSha256 === rows[0].sha256),
        true,
    );
    assert.equal(
        logs.some((entry) => Object.hasOwn(entry, "sha256")),
        false,
    );
    const adopted = { id: "adopted", name: "old", size: 2 };
    records.set(adopted.id, adopted);
    await queue.adoptMessage(adopted.id, { id: 50 }, "file");
    assert.equal(adopted.sha256, undefined);
});

for (const enabled of [true, false]) {
    test(`settle stops after account switch: owner=${enabled}`, async () => {
        let scope = {};
        let resolveRecord;
        const writes = [];
        const queue = await load(
            "../../src/utils/uploadQueue.js",
            {
                UPLOAD_OWNER: enabled,
                uploadScope: () => scope,
                isMigrating: () => false,
                isOnline: () => true,
                getClient: () => ({}),
                onClientChange() {},
                helpers: {},
                createFile: (row) => ({ ...row, id: "1" }),
                fileOps: {
                    getByID: () =>
                        new Promise((resolve) => {
                            resolveRecord = resolve;
                        }),
                    setFileId: () => writes.push("tree"),
                },
                Store: { dispatch: () => writes.push("progress") },
                batchProgress() {},
                queuedProgress() {},
                completedProgress() {},
                logEntry() {},
                patchEntry: () => writes.push("log"),
                saveHandle() {},
                dropEntry: () => writes.push("drop"),
                settleWrites: async () => {},
                fromUpload: () => writes.push("preview"),
                uploadFile: async () => ({ message: { id: 42 }, changes: {} }),
            },
            ["enqueueUpload"],
        );
        queue.enqueueUpload({ file: { name: "x", size: 1 } });
        await new Promise(setImmediate);
        assert.ok(resolveRecord);
        scope = {};
        writes.length = 0;
        resolveRecord({ id: "1", name: "new-account" });
        await new Promise(setImmediate);
        assert.deepEqual(writes, []);
    });
}

for (const enabled of [true, false]) {
    for (const switched of [true, false]) {
        test(`in-flight upload scope guard: owner=${enabled}, switched=${switched}`, async () => {
            let scope = {};
            let client = {};
            let callbacks;
            let finish;
            let saver;
            const records = new Map();
            const writes = [];
            const queue = await load(
                "../../src/utils/uploadQueue.js",
                {
                    UPLOAD_OWNER: enabled,
                    uploadScope: () => scope,
                    isMigrating: () => false,
                    isOnline: () => true,
                    getClient: () => client,
                    onClientChange() {},
                    helpers: {},
                    createFile: (row) => {
                        const record = { ...row, id: "1" };
                        records.set(record.id, record);
                        return record;
                    },
                    getRecord: (id) => records.get(id),
                    fileOps: {
                        getByID: async (id) => records.get(id),
                        setFileId: async (id, fileId, extra) => {
                            writes.push("tree");
                            Object.assign(records.get(id), extra, {
                                file_id: fileId,
                            });
                        },
                    },
                    flush: async () => {},
                    Store: { dispatch: () => writes.push("progress") },
                    batchProgress() {},
                    queuedProgress() {},
                    completedProgress() {},
                    logEntry() {},
                    patchEntry: () => writes.push("log"),
                    saveHandle() {},
                    dropEntry: () => writes.push("drop"),
                    settleWrites: async () => writes.push("settleWrites"),
                    fromUpload: () => writes.push("preview"),
                    setInterval: (fn) => {
                        saver = fn;
                        return 1;
                    },
                    clearInterval() {},
                    uploadFile: (_id, _file, options) => {
                        callbacks = options;
                        return new Promise((resolve) => {
                            finish = resolve;
                        });
                    },
                },
                ["enqueueUpload"],
            );
            queue.enqueueUpload({ file: { name: "x", size: 1 } });
            await new Promise(setImmediate);
            assert.ok(callbacks);
            if (switched) {
                scope = {};
                records.set("1", { id: "1", name: "new-account" });
            } else client = {};
            writes.length = 0;
            callbacks.resume.done = new Set([1]);
            saver();
            await callbacks.onPiece();
            if (switched) {
                assert.throws(
                    () => callbacks.onSend("file"),
                    /account changed/,
                );
                assert.throws(
                    () => callbacks.onProgress(50),
                    /account changed/,
                );
                await assert.rejects(
                    callbacks.onEncryption(),
                    /account changed/,
                );
            } else {
                callbacks.onProgress(50);
                await callbacks.onEncryption();
                await callbacks.onSend("file");
            }
            finish({ message: { id: 42 }, changes: { sentAs: "file" } });
            await new Promise(setImmediate);
            if (switched) {
                assert.deepEqual(writes, []);
                assert.deepEqual(records.get("1"), {
                    id: "1",
                    name: "new-account",
                });
            } else {
                assert.equal(records.get("1").file_id, 42);
                assert.ok(writes.includes("log"));
                assert.ok(writes.includes("tree"));
            }
        });
    }
}

for (const enabled of [true, false]) {
    for (const action of ["cancel", "switch"]) {
        test(`hash ${action} stops send with upload owner ${enabled}`, async () => {
            let scope = {};
            const controller = new AbortController();
            let sent = 0;
            let signal;
            const record = { id: "1", name: "x", size: 1 };
            const queue = await load(
                "../../src/utils/uploadQueue.js",
                {
                    UPLOAD_OWNER: enabled,
                    uploadScope: () => scope,
                    uploadScopeSignal: () => controller.signal,
                    isMigrating: () => false,
                    isOnline: () => true,
                    getClient: () => ({}),
                    onClientChange() {},
                    helpers: {},
                    createFile: () => record,
                    getRecord: () => record,
                    Store: { dispatch() {} },
                    batchProgress() {},
                    queuedProgress() {},
                    completedProgress() {},
                    logEntry() {},
                    patchEntry() {},
                    saveHandle() {},
                    dropEntry() {},
                    hashBlob: (_file, options) =>
                        new Promise((resolve, reject) => {
                            signal = options.signal;
                            signal.addEventListener(
                                "abort",
                                () => reject(new Error("aborted")),
                                { once: true },
                            );
                        }),
                    uploadFile: async () => {
                        sent++;
                    },
                },
                ["enqueueUpload", "cancelUploads", "hasJob"],
            );
            queue.enqueueUpload({ file: { name: "x", size: 1 } });
            if (action === "cancel") queue.cancelUploads([record.id]);
            else {
                scope = {};
                controller.abort();
            }
            assert.equal(signal.aborted, true);
            await new Promise(setImmediate);
            assert.equal(sent, 0);
            assert.equal(queue.hasJob(record.id), false);
        });
    }
}

for (const result of ["skip", "denied", "throw", "granted"]) {
    test(`write permission ${result} keeps uploads safe`, async () => {
        let answer;
        let skip;
        const request = new Promise((resolve, reject) => {
            answer =
                result === "throw"
                    ? () => reject(new Error("denied"))
                    : resolve;
        });
        const skipped = new Promise((resolve) => {
            skip = resolve;
        });
        const root = {
            kind: "file",
            requestPermission: () => request,
            queryPermission: async () =>
                result === "granted" ? "granted" : "prompt",
        };
        const entries = [{ handle: { root } }];
        const pickers = await load("../../src/utils/pickers.js", {}, [
            "waitForWrite",
            "removePicked",
            "KEPT",
        ]);
        const waiting = pickers.waitForWrite(entries, {}, skipped);
        if (result === "skip") skip();
        else answer(result === "granted" ? "granted" : "denied");
        assert.equal(await waiting, result === "granted");
        if (result !== "granted") {
            assert.equal(
                await pickers.removePicked(entries[0].handle, {}),
                pickers.KEPT.permission,
            );
            if (result === "skip") {
                answer("granted");
                await request;
                root.queryPermission = async () => "granted";
                root.getFile = async () => ({ size: 1, lastModified: 1 });
                root.remove = async () => {};
                assert.equal(
                    await pickers.removePicked(entries[0].handle, {
                        size: 1,
                        lastModified: 1,
                    }),
                    null,
                );
            }
        }
    });
}

test("failed enqueue is not counted as queued", async () => {
    const actions = await load(
        "../../src/utils/driveActions.js",
        {
            UPLOAD_OWNER: false,
            SPLIT_RAW: true,
            uploadScope: () => ({}),
            uploadLimit: () => Infinity,
            buildTreeFromPaths: () => ({
                folders: [],
                files: [{ file: { name: "a", size: 1 } }],
            }),
            getSnapshot: () => ({ records: [] }),
            enqueueUpload: () => undefined,
        },
        ["uploadEntries"],
    );
    const counts = await actions.uploadEntries([], null);
    assert.equal(counts.queued, 0);
    assert.match(counts.reason, /Không thể/);
});

test("later batches do not prompt after permission was skipped", async () => {
    const pickers = await load("../../src/utils/pickers.js", {}, [
        "waitForWrite",
    ]);
    const entries = [
        {
            handle: {
                root: {
                    kind: "file",
                    requestPermission() {
                        throw new Error("unexpected prompt");
                    },
                },
            },
        },
    ];
    assert.equal(
        await pickers.waitForWrite(entries, {}, new Promise(() => {}), true),
        false,
    );
    assert.equal(entries[0].handle.permissionDenied, undefined);
});

test("chosen folder covers only its own loose files", async () => {
    const file = { size: 1, lastModified: 1 };
    let removed = false;
    const first = { kind: "file" };
    const second = { kind: "file", queryPermission: async () => "prompt" };
    const folder = {
        resolve: async (root) => (root === first ? ["a"] : null),
        queryPermission: async () => "granted",
        getFileHandle: async () => ({ getFile: async () => file }),
        removeEntry: async () => {
            removed = true;
        },
    };
    const entries = [{ handle: { root: first } }, { handle: { root: second } }];
    const run = {};
    const pickers = await load(
        "../../src/utils/pickers.js",
        {
            UPLOAD_OWNER: true,
            uploadScope: () => "owner",
            loadFolders: async () => [],
            saveFolders: async () => {},
            uuid4: () => "id",
            window: { showDirectoryPicker: async () => folder },
        },
        ["waitForWrite", "removePicked", "KEPT"],
    );
    assert.equal(
        await pickers.waitForWrite(entries, run, new Promise(() => {})),
        false,
    );
    assert.equal(run.outsideFolder, 1);
    assert.equal(entries[1].handle.root, second);
    assert.equal(await pickers.removePicked(entries[0].handle, file), null);
    assert.equal(removed, true);
    assert.equal(
        await pickers.removePicked(entries[1].handle, file),
        pickers.KEPT.permission,
    );
});

for (const scenario of ["skip", "switch", "switch-disabled"]) {
    test(`abandoned folder picker: ${scenario}`, async () => {
        let scope = {};
        let choose, skip;
        let saved = 0;
        const picker = new Promise((resolve) => {
            choose = resolve;
        });
        const skipped = new Promise((resolve) => {
            skip = resolve;
        });
        const folder = { resolve: async () => ["a"] };
        const pickers = await load(
            "../../src/utils/pickers.js",
            {
                UPLOAD_OWNER: scenario !== "switch-disabled",
                uploadScope: () => scope,
                loadFolders: async () => [],
                saveFolders: async () => {
                    saved++;
                },
                uuid4: () => "id",
                window: { showDirectoryPicker: () => picker },
            },
            ["waitForWrite"],
        );
        const entries = [
            { handle: { root: { kind: "file" } } },
            { handle: { root: { kind: "file" } } },
        ];
        const waiting = pickers.waitForWrite(entries, {}, skipped);
        await new Promise(setImmediate);
        if (scenario === "skip") skip();
        else scope = {};
        choose(folder);
        await waiting;
        await new Promise(setImmediate);
        assert.equal(saved, scenario === "switch-disabled" ? 1 : 0);
    });
}

for (const state of [
    "live",
    "trashed",
    "parent-trashed",
    "deleted",
    "replaced",
    "switched",
    "switch-during-save",
]) {
    test(`original retry rechecks persisted tree: ${state}`, async () => {
        let unavailable = true;
        let savedMessage = null;
        let nextRecord = 0;
        let afterSave = () => {};
        const drive = await load(
            "../../src/services/drive.js",
            {
                uuid4: () => (nextRecord++ === 0 ? "upload" : "folder"),
                api: {
                    getTree: async () => ({ version: 0 }),
                    putTreeShards: async ({ shards }) => {
                        if (unavailable) throw new Error("offline");
                        savedMessage = Object.values(shards)
                            .flatMap((blob) => blob.records)
                            .find((record) => record.id === "upload")?.file_id;
                        afterSave();
                        return { version: 1 };
                    },
                },
                encryptJson: async (_, value) => ({ ...value, ct: "x" }),
                setTimeout: () => 0,
            },
            [
                "openDrive",
                "getRecord",
                "createFile",
                "createFolder",
                "update",
                "trash",
                "removeRecords",
                "fileOps",
                "flush",
            ],
        );
        await drive.openDrive({});
        let scope = {};
        let removed = 0;
        let dropped = false;
        let completed;
        const finished = new Promise((resolve) => {
            completed = resolve;
        });
        const actions = [];
        const queue = await load(
            "../../src/utils/uploadQueue.js",
            {
                ...drive,
                isMigrating: () => false,
                UPLOAD_OWNER: true,
                uploadScope: () => scope,
                onClientChange() {},
                isOnline: () => true,
                getClient: () => ({}),
                helpers: {},
                Store: {
                    dispatch(action) {
                        actions.push(action);
                        if (action?.type === "COMPLETED") completed(action);
                    },
                },
                batchProgress() {},
                queuedProgress() {},
                completedProgress: (id, kept) => ({
                    type: "COMPLETED",
                    id,
                    kept,
                }),
                keptProgress: (id, name, kept) => ({
                    type: "KEPT",
                    id,
                    name,
                    kept,
                }),
                logEntry() {},
                patchEntry() {},
                saveHandle() {},
                dropEntry() {
                    dropped = true;
                },
                settleWrites: async () => {},
                uploadFile: async () => ({ message: { id: 42 }, changes: {} }),
                fromUpload() {},
                KEPT: {
                    notStored: "not stored",
                    permission: "permission",
                    locked: "locked",
                    trashed: "trashed",
                    gone: "gone",
                },
                removePicked: async () => {
                    assert.equal(
                        savedMessage,
                        42,
                        "server must acknowledge message before deletion",
                    );
                    removed++;
                    return null;
                },
            },
            ["enqueueUpload", "canRetryRemove", "retryRemoveOriginals"],
        );
        const record = queue.enqueueUpload({
            file: { name: "original", size: 1 },
            removeOriginal: true,
            handle: { root: { requestPermission: async () => "granted" } },
        });
        assert.equal((await finished).kept, "not stored");
        assert.equal(drive.getRecord(record.id).file_id, 42);
        assert.equal(drive.getRecord(record.id).sha256, "a".repeat(64));
        assert.equal(drive.getRecord(record.id).hashedSize, 1);
        assert.equal(removed, 0);
        assert.equal(queue.canRetryRemove(record.id), true);
        await queue.retryRemoveOriginals([record.id]);
        assert.equal(removed, 0, "a failed save must keep the original");
        unavailable = false;
        if (state === "trashed") drive.trash([record.id]);
        if (state === "parent-trashed") {
            const folder = drive.createFolder("folder");
            drive.update(record.id, { parent: folder.id });
            drive.trash([folder.id]);
        }
        if (state === "deleted") await drive.removeRecords([record.id]);
        if (state === "replaced") drive.update(record.id, { file_id: 99 });
        if (state === "switched") scope = {};
        if (state === "switch-during-save")
            afterSave = () => {
                scope = {};
            };
        await queue.retryRemoveOriginals([record.id]);
        if (state !== "live") {
            assert.equal(removed, 0, "unsafe originals must be retained");
            assert.equal(queue.canRetryRemove(record.id), false);
            if (state !== "switched" && state !== "switch-during-save") {
                assert.equal(
                    actions.at(-1).kept,
                    state.includes("trashed") ? "trashed" : "gone",
                );
            }
            return;
        }
        assert.equal(removed, 1);
        assert.equal(dropped, true);
        assert.equal(actions.at(-1).kept, null);
        assert.equal(queue.canRetryRemove(record.id), false);
    });
}

for (const [uploadOwner, logOwner] of [
    [true, true],
    [true, false],
    [false, true],
    [false, false],
]) {
    test(`upload scope signal follows account session: upload owner=${uploadOwner}, log owner=${logOwner}`, async () => {
        const log = await load(
            "../../src/services/uploadLog.js",
            {
                LOG_OWNER: logOwner,
                UPLOAD_OWNER: uploadOwner,
                uuid4: () => "tab",
                navigator: {},
            },
            [
                "openUploadLog",
                "closeUploadLog",
                "uploadScope",
                "uploadScopeSignal",
            ],
        );
        const telegram = await load(
            "../../src/services/telegram.js",
            { offloadDecryption() {} },
            ["setClient", "stopClient"],
        );
        assert.equal(log.uploadScopeSignal(null).aborted, true);
        log.openUploadLog("alice", "key-A");
        const alice = log.uploadScope();
        const signal = log.uploadScopeSignal(alice);
        assert.equal(signal.aborted, false);
        telegram.setClient({ destroy: async () => {} });
        await telegram.stopClient();
        telegram.setClient({});
        assert.equal(log.uploadScope(), alice);
        assert.equal(signal.aborted, false);
        let aborted = false;
        signal.addEventListener("abort", () => {
            aborted = true;
        });
        log.openUploadLog("bob", "key-B");
        assert.equal(aborted, true);
        assert.equal(log.uploadScopeSignal(alice).aborted, true);
        const bob = log.uploadScope();
        const bobSignal = log.uploadScopeSignal(bob);
        const closed = log.closeUploadLog();
        assert.equal(bobSignal.aborted, true);
        assert.equal(log.uploadScopeSignal(bob).aborted, true);
        await closed;
    });
}

for (const enabled of [true, false]) {
    test(`deferred log writes stay with original owner: flag=${enabled}`, async () => {
        const rows = new Map();
        const handles = new Map();
        const store = (data) => ({
            put: (value, id) => data.set(id, value),
            delete: (id) => data.delete(id),
        });
        const log = await load(
            "../../src/services/uploadLog.js",
            {
                LOG_OWNER: enabled,
                uuid4: () => "tab",
                navigator: {},
                encryptJson: async (key, entry) => ({ key, entry }),
                indexedDB: {
                    open() {
                        const req = {};
                        queueMicrotask(() => {
                            req.result = {
                                close() {},
                                transaction() {
                                    const tx = {
                                        objectStore: (name) =>
                                            store(
                                                name === "entries"
                                                    ? rows
                                                    : handles,
                                            ),
                                    };
                                    setImmediate(() => tx.oncomplete());
                                    return tx;
                                },
                            };
                            req.onsuccess();
                        });
                        return req;
                    },
                },
                setTimeout: () => 0,
            },
            [
                "openUploadLog",
                "closeUploadLog",
                "logEntry",
                "patchEntry",
                "settleWrites",
            ],
        );
        log.openUploadLog("alice", "key-A");
        log.logEntry("upload", { path: "private-folder/file" });
        log.patchEntry("upload", { messageId: 123 });
        const closed = log.closeUploadLog();
        log.openUploadLog("bob", "key-B");
        await closed;
        await log.settleWrites();
        assert.equal(rows.get("upload").username, enabled ? "alice" : "bob");
        assert.equal(rows.get("upload").blob.key, enabled ? "key-A" : "key-B");
        assert.equal(rows.get("upload").blob.entry.messageId, 123);
    });
}

test("in-flight upload cannot acquire another account after preparing media", async () => {
    let prepared;
    const preparation = new Promise((resolve) => {
        prepared = resolve;
    });
    let current = true;
    let transferred = false;
    const uploader = await load(
        "../../src/utils/uploadFile.js",
        {
            Api: {},
            errors: {},
            SPLIT_RAW: true,
            sliceLimit: () => Infinity,
            splitSizes,
            pieceName,
            turns: () => ({ take: async () => {}, give() {} }),
            typeOf: () => "application/octet-stream",
            makeThumb: () => preparation,
            getClient: () => {
                throw new Error("Must use bound client");
            },
            uploadParts: async () => {
                transferred = true;
            },
        },
        ["uploadFile"],
    );
    const pending = uploader.uploadFile(
        "id",
        { size: 1 },
        {
            client: {},
            assertCurrent: () => {
                if (!current) throw new Error("Upload account changed");
            },
        },
    );
    current = false;
    prepared(null);
    await assert.rejects(pending, { message: "Upload account changed" });
    assert.equal(transferred, false);
});

for (const enabled of [true, false]) {
    test(`stream blocks navigation and active MIME: flag=${enabled}`, async () => {
        const listeners = {};
        let asked = 0;
        let mime = "text/html";
        const client = {
            postMessage(_, [port]) {
                asked++;
                port.onmessage({
                    data: {
                        bytes: new Uint8Array([1]).buffer,
                        start: 0,
                        size: 1,
                        type: mime,
                    },
                });
            },
        };
        await load(
            "../../public/sw.js",
            {
                self: {
                    location: {
                        href: `https://cg.test/sw.js?streamGuard=${
                            enabled ? 1 : 0
                        }`,
                        origin: "https://cg.test",
                    },
                    addEventListener: (type, fn) => {
                        listeners[type] = fn;
                    },
                    clients: {
                        get: async () => client,
                        matchAll: async () => [client],
                    },
                },
                MessageChannel: class {
                    constructor() {
                        this.port1 = {};
                        this.port2 = this.port1;
                    }
                },
            },
            [],
        );
        async function request(
            destination,
            clientId = "tab",
            url = "https://cg.test/stream/1/x.html",
        ) {
            let response;
            listeners.fetch({
                clientId,
                request: {
                    url,
                    method: "GET",
                    destination,
                    headers: new Headers(),
                },
                respondWith: (value) => {
                    response = value;
                },
            });
            return await response;
        }
        assert.equal((await request("document")).status, enabled ? 403 : 206);
        if (enabled) assert.equal(asked, 0);
        const media = await request("video");
        assert.equal(media.status, 206);
        assert.equal(
            media.headers.get("Content-Type"),
            enabled ? "application/octet-stream" : "text/html",
        );
        assert.equal(
            media.headers.get("X-Content-Type-Options"),
            enabled ? "nosniff" : null,
        );
        mime = "video/mp4";
        const video = await request("video");
        assert.equal(video.status, 206);
        assert.equal(video.headers.get("Content-Type"), "video/mp4");
        assert.equal(video.headers.get("Content-Range"), "bytes 0-0/1");
        assert.equal((await request("video", "")).status, enabled ? 403 : 206);

        // Public share preview stream obeys the exact same STREAM_GUARD policy
        const shareUrl = "https://cg.test/share-stream/share123/video.mp4";
        assert.equal(
            (await request("document", "tab", shareUrl)).status,
            enabled ? 403 : 206,
        );
        const shareVideo = await request("video", "tab", shareUrl);
        assert.equal(shareVideo.status, 206);
        assert.equal(shareVideo.headers.get("Content-Type"), "video/mp4");
        assert.equal(
            shareVideo.headers.get("X-Content-Type-Options"),
            enabled ? "nosniff" : null,
        );
        assert.equal(
            (await request("video", "", shareUrl)).status,
            enabled ? 403 : 206,
        );
    });

    for (const changed of [true, false]) {
        test(`queued upload account transition: flag=${enabled}, changed=${changed}`, async () => {
            let scope = {};
            let online = false;
            let listener;
            const sent = [];
            const records = new Map();
            let next = 0;
            const queue = await load(
                "../../src/utils/uploadQueue.js",
                {
                    isMigrating: () => false,
                    UPLOAD_OWNER: enabled,
                    helpers: {},
                    uploadScope: () => scope,
                    createFile: (r) => {
                        const row = { ...r, id: String(++next) };
                        records.set(row.id, row);
                        return row;
                    },
                    getRecord: (id) => records.get(id),
                    isOnline: () => online,
                    getClient: () => ({ account: "B" }),
                    onClientChange: (fn) => {
                        listener = fn;
                    },
                    Store: { dispatch() {} },
                    batchProgress() {},
                    queuedProgress() {},
                    completedProgress() {},
                    retryingProgress() {},
                    errorProgress() {},
                    logEntry() {},
                    saveHandle() {},
                    patchEntry() {},
                    dropEntry() {},
                    settleWrites: async () => {},
                    uploadFile: async (_, file) => {
                        sent.push(file.name);
                        throw { maybeSent: true };
                    },
                    isFinal: () => true,
                    setTimeout: () => 0,
                },
                ["enqueueUpload", "hasJob"],
            );
            const record = queue.enqueueUpload({
                file: { name: "private-A", size: 1 },
            });
            if (changed) scope = {};
            online = true;
            listener({});
            await new Promise(setImmediate);
            assert.equal(sent.length, changed ? 0 : 1);
            if (enabled && changed)
                assert.equal(queue.hasJob(record.id), false);
        });
    }
}

test("giving up on a cut upload that failed midway deletes its slices", async () => {
    const scope = {};
    const deleted = [];
    const client = {
        deleteMessages: async (_to, ids) => deleted.push(...ids),
    };
    const records = new Map();
    let next = 0;
    let failedAt;
    const failedOnce = new Promise((resolve) => {
        failedAt = resolve;
    });
    const queue = await load(
        "../../src/utils/uploadQueue.js",
        {
            isMigrating: () => false,
            UPLOAD_OWNER: false,
            helpers: {},
            uploadScope: () => scope,
            createFile: (r) => {
                const row = { ...r, id: String(++next) };
                records.set(row.id, row);
                return row;
            },
            getRecord: (id) => records.get(id),
            isOnline: () => true,
            getClient: () => client,
            onClientChange() {},
            Store: { dispatch() {} },
            batchProgress() {},
            queuedProgress() {},
            completedProgress() {},
            retryingProgress() {},
            errorProgress: () => failedAt(),
            logEntry() {},
            saveHandle() {},
            patchEntry() {},
            dropEntry() {},
            settleWrites: async () => {},
            isFinal: () => true,
            setTimeout: () => 0,
            uploadFile: async (_id, _file, { resume }) => {
                // two slices out, the third fails
                resume.pieces = [
                    { id: 11, size: 1 },
                    { id: 12, size: 1 },
                ];
                throw new Error("slice 3 failed");
            },
        },
        ["enqueueUpload", "cancelUploads"],
    );
    const record = queue.enqueueUpload({ file: { name: "x.mkv", size: 3 } });
    await failedOnce;
    queue.cancelUploads([record.id]);
    await new Promise(setImmediate);
    assert.deepEqual(deleted, [11, 12]);
});

test("in-flight upload rechecks owner immediately before send", async () => {
    let resume;
    const sending = new Promise((resolve) => {
        resume = resolve;
    });
    let reached;
    const ready = new Promise((resolve) => {
        reached = resolve;
    });
    let current = true;
    let sent = false;
    const uploader = await load(
        "../../src/utils/uploadFile.js",
        {
            Api: {},
            errors: { RPCError: class extends Error {} },
            SPLIT_RAW: true,
            sliceLimit: () => Infinity,
            splitSizes,
            pieceName,
            turns: () => ({ take: async () => {}, give() {} }),
            typeOf: () => "application/octet-stream",
            makeThumb: async () => null,
            performance,
            uploadParts: async () => ({}),
        },
        ["uploadFile"],
    );
    const pending = uploader.uploadFile(
        "id",
        { size: 1 },
        {
            client: {
                sendFile: async () => {
                    sent = true;
                },
            },
            assertCurrent: () => {
                if (!current) throw new Error("Upload account changed");
            },
            onSend: () => {
                reached();
                return sending;
            },
        },
    );
    await ready;
    current = false;
    resume();
    await assert.rejects(pending, { message: "Upload account changed" });
    assert.equal(sent, false);
});

test("upload dialog cannot enqueue into a later account", async () => {
    let scope = {};
    let answer;
    let queued = 0;
    const choice = new Promise((resolve) => {
        answer = resolve;
    });
    const file = { name: "private-A", size: 1 };
    const actions = await load(
        "../../src/utils/driveActions.js",
        {
            UPLOAD_OWNER: true,
            SPLIT_RAW: true,
            uploadScope: () => scope,
            uploadLimit: () => Infinity,
            buildTreeFromPaths: () => ({ folders: [], files: [{ file }] }),
            getSnapshot: () => ({
                records: [
                    {
                        id: "old",
                        type: "file",
                        name: file.name,
                        size: 1,
                        file_id: 1,
                    },
                ],
            }),
            enqueueUpload: () => {
                queued++;
            },
        },
        ["uploadEntries"],
    );
    const pending = actions.uploadEntries([], null, {
        onConflict: () => choice,
    });
    scope = {};
    answer("replace");
    await pending;
    assert.equal(queued, 0);
});

test("with SPLIT_RAW off a file over Telegram's limit is reported, not queued", async () => {
    const big = { name: "big.mkv", size: 11 };
    const small = { name: "small.txt", size: 5 };
    const queued = [];
    const reported = [];
    const actions = await load(
        "../../src/utils/driveActions.js",
        {
            UPLOAD_OWNER: false,
            SPLIT_RAW: false,
            KEPT: {},
            uploadScope: () => ({}),
            uploadLimit: () => 10,
            partsOf,
            buildTreeFromPaths: () => ({
                folders: [],
                files: [{ file: big }, { file: small }],
            }),
            getSnapshot: () => ({
                records: [1, 2].map((n) => ({
                    type: "file",
                    name: `big.part00${n}.mp4`,
                    parent: null,
                    file_id: n,
                })),
            }),
            enqueueUpload: ({ file }) => queued.push(file.name),
        },
        ["uploadEntries"],
    );
    const counts = await actions.uploadEntries([], null, {
        onTooBig: (files, limit) => reported.push({ files, limit }),
    });
    assert.deepEqual(queued, ["small.txt"]);
    assert.equal(counts.queued, 1);
    assert.equal(counts.skipped, 1);
    assert.equal(reported.length, 1);
    assert.equal(reported[0].limit, 10);
    assert.deepEqual(
        reported[0].files.map((f) => [f.name, f.size]),
        [["big.mkv", 11]],
    );
    assert.equal(reported[0].files[0].parts, 2);
});

test("with SPLIT_RAW on a file over the limit is queued whole", async () => {
    const big = { name: "big.mkv", size: 11 };
    const queued = [];
    const reported = [];
    const actions = await load(
        "../../src/utils/driveActions.js",
        {
            UPLOAD_OWNER: false,
            SPLIT_RAW: true,
            KEPT: {},
            uploadScope: () => ({}),
            uploadLimit: () => 10,
            partsOf,
            buildTreeFromPaths: () => ({ folders: [], files: [{ file: big }] }),
            getSnapshot: () => ({ records: [] }),
            enqueueUpload: ({ file }) => queued.push(file.name),
        },
        ["uploadEntries"],
    );
    const counts = await actions.uploadEntries([], null, {
        onTooBig: (files) => reported.push(files),
    });
    assert.deepEqual(queued, ["big.mkv"]);
    assert.equal(counts.queued, 1);
    assert.equal(reported.length, 0);
});

// what a module loaded in its own context returns is another realm's objects
const plain = (value) => JSON.parse(JSON.stringify(value));

const SLICE_GLOBALS = {
    Api: {},
    errors: { RPCError: class extends Error {} },
    File: class {
        constructor(parts, name) {
            this.size = parts[0].size;
            this.name = name;
        }
    },
    SPLIT_RAW: true,
    splitSizes,
    pieceName,
    turns: () => ({ take: async () => {}, give() {} }),
    typeOf: () => "application/octet-stream",
    makeThumb: async () => null,
    fitsAsPhoto: async () => false,
    performance,
    Store: { dispatch() {} },
    uploadProgress: () => ({}),
    sentChanges: () => ({}),
};

test("a file over the limit goes up as slices that add up to it", async () => {
    const MiB = 1024 * 1024;
    const size = 250 * MiB;
    const file = {
        name: "big.mkv",
        size,
        slice: (a, b) => ({ size: b - a }),
    };
    const uploaded = [];
    const sentOptions = [];
    const finals = [];
    let nextId = 10;
    const uploader = await load(
        "../../src/utils/uploadFile.js",
        {
            ...SLICE_GLOBALS,
            sliceLimit: () => 100 * MiB,
            typeOf: () => "video/x-matroska",
            probeVideo: async () => ({ thumb: "T", duration: 1 }),
            uploadParts: async (_client, piece, { resume }) => {
                uploaded.push([piece.name, piece.size]);
                // like the real one: remembers the slice in flight
                resume.fileId ??= uploaded.length;
                resume.done ??= new Set();
                return {};
            },
        },
        ["uploadFile"],
    );
    const resume = {};
    const result = await uploader.uploadFile("id", file, {
        asMedia: true,
        resume,
        client: {
            sendFile: async (_to, options) => {
                sentOptions.push(options);
                return { id: nextId++ };
            },
        },
        onSend: (_kind, final) => finals.push(final),
    });
    assert.deepEqual(plain(uploaded.map(([name]) => name)), [
        "big.mkv.001",
        "big.mkv.002",
        "big.mkv.003",
    ]);
    assert.equal(
        uploaded.reduce((sum, [, n]) => sum + n, 0),
        size,
    );
    assert.deepEqual(plain(finals), [false, false, true]);
    // only the first slice carries the picture; none is sent as a video
    assert.equal(sentOptions[0].thumb, "T");
    assert.equal(sentOptions[1].thumb, undefined);
    assert.ok(sentOptions.every((o) => o.forceDocument === true));
    assert.deepEqual(plain(result.messages), [10, 11, 12]);
    assert.equal(result.message.id, 10);
    assert.deepEqual(
        plain(result.changes.parts.map((p) => p.id)),
        [10, 11, 12],
    );
    assert.equal(
        result.changes.parts.reduce((sum, p) => sum + p.size, 0),
        size,
    );
    assert.deepEqual(
        messagesOf({ file_id: 10, ...plain(result.changes) }),
        [10, 11, 12],
    );
    // the slice in flight is cleared once its message is out
    assert.equal(resume.fileId, undefined);
    assert.equal(resume.pieces.length, 3);
});

test("a reopened tab goes on from the slices the log has, if still there", async () => {
    const MiB = 1024 * 1024;
    for (const goneId of [null, 11]) {
        const file = {
            name: "big.bin",
            size: 250 * MiB,
            slice: (a, b) => ({ size: b - a }),
        };
        const uploaded = [];
        const logged = [];
        let nextId = 20;
        const uploader = await load(
            "../../src/utils/uploadFile.js",
            {
                ...SLICE_GLOBALS,
                sliceLimit: () => 100 * MiB,
                uploadParts: async (_client, piece) => {
                    uploaded.push(piece.name);
                    return {};
                },
            },
            ["uploadFile"],
        );
        // what splitSizes makes of 250 MiB under a 100 MiB limit
        const size = Math.ceil(250 / 3) * MiB;
        const resume = {
            pieces: [
                { id: 10, size },
                { id: 11, size },
            ],
            verify: true,
        };
        const result = await uploader.uploadFile("id", file, {
            resume,
            onPiece: () => logged.push(resume.pieces.length),
            client: {
                getMessages: async (_to, { ids }) =>
                    ids.map((id) =>
                        id === goneId
                            ? null
                            : { id, media: { document: { size } } },
                    ),
                sendFile: async () => ({ id: nextId++ }),
            },
        });
        if (goneId === null) {
            // only the third slice goes up
            assert.deepEqual(uploaded, ["big.bin.003"]);
            assert.deepEqual(result.messages, [10, 11, 20]);
        } else {
            // slice 2 is gone: it and the third are sent again
            assert.deepEqual(uploaded, ["big.bin.002", "big.bin.003"]);
            assert.deepEqual(result.messages, [10, 20, 21]);
        }
        assert.ok(logged.length > 0, "each slice sent is logged");
    }
});

test("slices are cut for a free account until the profile says Premium", async () => {
    for (const [me, expected] of [
        [undefined, FREE_MAX],
        [{ premium: false }, FREE_MAX],
        [{ premium: true }, PREMIUM_MAX],
    ]) {
        const limits = await load(
            "../../src/utils/uploadLimit.js",
            {
                SPLIT_LARGE: true,
                Store: { getState: () => ({ auth: { me } }) },
                maxFileBytes,
            },
            ["sliceLimit"],
        );
        assert.equal(limits.sliceLimit(), expected);
    }
});

test("a bigger limit on retry still ends the slices at the end of the file", async () => {
    const MiB = 1024 * 1024;
    const file = {
        name: "big.bin",
        size: 250 * MiB,
        slice: (a, b) => ({ size: b - a }),
    };
    const sizes = [];
    let nextId = 30;
    const uploader = await load(
        "../../src/utils/uploadFile.js",
        {
            ...SLICE_GLOBALS,
            sliceLimit: () => 1000 * MiB,
            uploadParts: async (_client, piece) => {
                sizes.push(piece.size);
                return {};
            },
        },
        ["uploadFile"],
    );
    // one 84 MiB slice went out while the limit was still the small one
    const resume = { pieces: [{ id: 10, size: 84 * MiB }] };
    const result = await uploader.uploadFile("id", file, {
        resume,
        client: { sendFile: async () => ({ id: nextId++ }) },
    });
    assert.deepEqual(sizes, [166 * MiB]);
    assert.deepEqual(result.messages, [10, 30]);
});

test("a retry sends only the slices not sent yet", async () => {
    const MiB = 1024 * 1024;
    const file = {
        name: "big.bin",
        size: 250 * MiB,
        slice: (a, b) => ({ size: b - a }),
    };
    const uploaded = [];
    let failOnce = true;
    let nextId = 10;
    const uploader = await load(
        "../../src/utils/uploadFile.js",
        {
            ...SLICE_GLOBALS,
            sliceLimit: () => 100 * MiB,
            uploadParts: async (_client, piece) => {
                uploaded.push(piece.name);
                return {};
            },
        },
        ["uploadFile"],
    );
    const resume = {};
    const options = {
        resume,
        client: {
            sendFile: async () => {
                if (uploaded.length === 2 && failOnce) {
                    failOnce = false;
                    throw new Error("boom");
                }
                return { id: nextId++ };
            },
        },
    };
    await assert.rejects(uploader.uploadFile("id", file, options), {
        message: "boom",
    });
    assert.equal(resume.pieces.length, 1);
    const result = await uploader.uploadFile("id", file, options);
    // slice 1 once, slice 2 twice (its message failed), slice 3 once
    assert.deepEqual(plain(uploaded), [
        "big.bin.001",
        "big.bin.002",
        "big.bin.002",
        "big.bin.003",
    ]);
    assert.deepEqual(plain(result.messages), [10, 11, 12]);
});

test("Dropbox import stops when account changes during resolution", async () => {
    let scope = {};
    let resolveLink;
    let fetched = false;
    const resolution = new Promise((resolve) => {
        resolveLink = resolve;
    });
    const imports = await load(
        "../../src/services/dropboxImport.js",
        {
            UPLOAD_OWNER: true,
            uploadScope: () => scope,
            uploadLimit: () => Infinity,
            formatSize: String,
            api: { resolveDropbox: () => resolution },
            onClientChange() {},
            uuid4: () => "import",
            logEntry() {},
            dropEntry() {
                throw new Error("Must retain original account's log");
            },
            AbortController,
            fetch: () => {
                fetched = true;
                throw new Error("Must not fetch");
            },
            useSyncExternalStore: (_, snapshot) => snapshot(),
        },
        ["startImport", "useImports"],
    );
    imports.startImport(["https://www.dropbox.com/s/x/file"], null);
    scope = {};
    resolveLink({ url: "https://example.invalid/file" });
    await new Promise(setImmediate);
    assert.equal(fetched, false);
    assert.equal(imports.useImports()[0].status, "cancelled");
});
