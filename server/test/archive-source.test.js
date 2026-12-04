import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";

const load = (path) =>
    readFileSync(new URL(path, import.meta.url), "utf8")
        .replace(/import\s[\s\S]*?\sfrom\s["'][^"']+["'];\s*/g, "")
        .replace(/export default /g, "")
        .replace(/export /g, "");

function fixture({
    size = 4,
    encrypted = false,
    split = false,
    storage = true,
    locks,
} = {}) {
    const record = {
        id: "a",
        type: "file",
        file_id: 1,
        size,
        mime: "application/zip",
    };
    if (encrypted) record.enc = { size };
    if (split) record.parts = [{ id: 1 }, { id: 2, enc: { size: 2 } }];
    const entries = new Map([["unrelated", new Blob(["keep"])]]);
    const events = [];
    let scope = {};
    let current = record;
    let fault;
    let messageHook;
    let partHook;
    let abortFault;
    let truncateFault;
    let removeFault;
    const folder = {
        async *entries() {
            for (const name of entries.keys()) yield [name, { kind: "file" }];
        },
        async getFileHandle(name) {
            events.push("allocate");
            entries.set(name, null);
            return {
                async createWritable() {
                    return {
                        async truncate() {
                            if (truncateFault) throw truncateFault;
                        },
                        async write() {
                            events.push("write");
                        },
                        async close() {
                            entries.set(name, new Blob(["disk"]));
                        },
                        async abort() {
                            events.push("abort");
                            if (abortFault) throw abortFault;
                        },
                    };
                },
                async getFile() {
                    return entries.get(name);
                },
            };
        },
        async removeEntry(name) {
            if (removeFault) throw removeFault;
            events.push("remove");
            entries.delete(name);
        },
    };
    const client = {
        async getMessages(peer, { ids }) {
            events.push([peer, ids]);
            if (messageHook) await messageHook();
            return (Array.isArray(ids) ? ids : [ids]).map(() => ({
                media: { document: { size, mimeType: "application/zip" } },
            }));
        },
    };
    const context = {
        Blob,
        DOMException,
        Uint8Array,
        crypto: webcrypto,
        console,
        navigator: {
            locks,
            storage: storage
                ? {
                      getDirectory: async () => ({
                          getDirectoryHandle: async () => folder,
                          async *entries() {},
                      }),
                  }
                : {},
        },
        Api: { InputDocumentFileLocation: class {} },
        getRecord: (id) => (id === "a" ? current : undefined),
        uploadScope: () => scope,
        getClient: () => client,
        Store: { dispatch() {} },
        downloadProgress: () => ({ type: "DOWNLOADING" }),
        completedProgress: () => ({ type: "COMPLETE" }),
        errorProgress: () => ({ type: "ERROR" }),
        messagesOf: (r) =>
            r.parts?.length > 1 ? r.parts.map((p) => p.id) : [r.file_id],
        CHUNK: 4,
        filePart: async (_client, file, index, partSize) => {
            events.push("download");
            if (partHook) await partHook(index);
            if (fault) throw fault;
            return new Uint8Array(
                Math.min(partSize, file.size - index * partSize),
            );
        },
        downloadParts: async (_client, _file, options) => {
            events.push("download");
            if (fault) throw fault;
            if (options.write) await options.write(new Uint8Array([1]), 0);
            options.onProgress?.(1);
            return new Uint8Array([1]);
        },
        encryptedRange: async () => {
            events.push("decrypt");
            if (fault) throw fault;
            return new Uint8Array([1, 2]);
        },
    };
    vm.runInNewContext(
        `${load("../../src/services/archive/archiveTemp.js")}\n${load(
            "../../src/utils/downloadFile.js",
        )}\n${load(
            "../../src/services/archive/archiveSource.js",
        )}\nthis.run = fetchArchiveSource;`,
        context,
    );
    return {
        record,
        client,
        fetch: context.fetchFile,
        entries,
        setMessageHook: (hook) => {
            messageHook = hook;
        },
        setPartHook: (hook) => {
            partHook = hook;
        },
        setAbortFault: (error) => {
            abortFault = error;
        },
        setRemoveFault: (error) => {
            removeFault = error;
        },
        setTruncateFault: (error) => {
            truncateFault = error;
        },
        events,
        run: (opts = {}) =>
            context.run(record, { assertCurrent() {}, ...opts }),
        switchScope: () => {
            scope = {};
        },
        setFault: (e) => {
            fault = e;
        },
        remove: () => {
            current = undefined;
        },
    };
}

test("large source requires OPFS before downloading bytes", async () => {
    const f = fixture({ size: 64 * 1024 * 1024 + 1, storage: false });
    await assert.rejects(f.run(), /archive_source_opfs_required/);
    assert.equal(f.events.includes("download"), false);
});

test("small source uses owned Telegram path and propagates errors", async () => {
    const f = fixture();
    const result = await f.run();
    assert.equal(result.blob.size, 4);
    assert.deepEqual(f.events[0], ["me", 1]);
    await result.dispose();
    const error = new Error("source failure");
    f.setFault(error);
    await assert.rejects(f.run(), (e) => e === error);
});

test("split encrypted source uses me, decrypts and disposes only its own file", async () => {
    const f = fixture({ split: true });
    const result = await f.run();
    assert.deepEqual(f.events[0], ["me", [1, 2]]);
    assert.ok(f.events.includes("decrypt"));
    assert.equal(f.entries.size, 2);
    await result.dispose();
    await result.dispose();
    assert.deepEqual([...f.entries.keys()], ["unrelated"]);
});

test("abort or scope change cleans owned temporary file", async () => {
    for (const mode of ["abort", "scope"]) {
        const f = fixture({ split: true });
        const controller = new AbortController();
        let calls = 0;
        await assert.rejects(
            f.run({
                signal: controller.signal,
                assertCurrent() {
                    if (++calls === 4) {
                        if (mode === "abort") controller.abort();
                        else f.switchScope();
                    }
                },
            }),
        );
        assert.deepEqual([...f.entries.keys()], ["unrelated"]);
    }
});

test("invalid, missing, trashed and stale records are rejected", async () => {
    for (const change of [
        (f) => {
            f.record.file_id = null;
        },
        (f) => {
            f.record.trashedAt = 1;
        },
        (f) => f.remove(),
    ]) {
        const f = fixture();
        change(f);
        await assert.rejects(f.run(), /archive_source_(invalid|stale)/);
        assert.equal(f.events.length, 0);
    }
});

test("abort after completion removes temp and source errors remove temp", async () => {
    const completed = fixture({ split: true });
    const controller = new AbortController();
    const source = await completed.run({ signal: controller.signal });
    controller.abort();
    await source.dispose();
    assert.deepEqual([...completed.entries.keys()], ["unrelated"]);
    const failed = fixture({ split: true });
    const error = new Error("read failed");
    failed.setFault(error);
    await assert.rejects(failed.run(), (e) => e === error);
    assert.deepEqual([...failed.entries.keys()], ["unrelated"]);
});

const deferred = () => {
    let resolve;
    const promise = new Promise((r) => {
        resolve = r;
    });
    return { promise, resolve };
};

test("account change while awaiting messages allocates nothing", async () => {
    for (const split of [false, true]) {
        const f = fixture({ split, size: 64 * 1024 * 1024 + 1 });
        const gate = deferred();
        f.setMessageHook(() => gate.promise);
        const run = f.run();
        f.switchScope();
        gate.resolve();
        await assert.rejects(run, /archive_source_stale/);
        assert.equal(f.events.includes("allocate"), false);
    }
});

test("invalid split sizes and overflow allocate nothing", async () => {
    for (const sizes of [
        [-1, 2],
        [1.5, 2],
        [Number.MAX_SAFE_INTEGER, 2],
        [1, NaN],
    ]) {
        const f = fixture({ split: true });
        f.record.parts[0].enc = { size: sizes[0] };
        f.record.parts[1].enc.size = sizes[1];
        await assert.rejects(f.run(), /archive_source_invalid_size/);
        assert.equal(f.events.includes("allocate"), false);
    }
});

test("abort during read waits for read and prevents writes", async () => {
    const f = fixture({ split: true });
    const gate = deferred();
    const controller = new AbortController();
    f.setPartHook(() => gate.promise);
    const run = f.run({ signal: controller.signal });
    while (!f.events.includes("download"))
        await new Promise((r) => setImmediate(r));
    controller.abort();
    gate.resolve();
    await assert.rejects(run);
    assert.equal(f.events.includes("write"), false);
    assert.ok(f.events.indexOf("abort") < f.events.indexOf("remove"));
    assert.deepEqual([...f.entries.keys()], ["unrelated"]);
});

test("owned reads are serial and stop on failure before cleanup", async () => {
    const f = fixture({ split: true, size: 1024 * 1024 });
    const failure = new Error("second part failed");
    f.setPartHook((index) => {
        if (index === 1) throw failure;
    });
    await assert.rejects(f.run(), (error) => error === failure);
    assert.equal(f.events.filter((e) => e === "download").length, 2);
    assert.equal(f.events.filter((e) => e === "write").length, 1);
    assert.ok(f.events.indexOf("write") < f.events.indexOf("remove"));
});

test("abort failure is attached and file remains; truncate failure aborts first", async () => {
    for (const truncate of [false, true]) {
        const f = fixture({ split: true });
        const primary = new Error("primary");
        const cleanup = new Error("abort failed");
        f.setAbortFault(cleanup);
        if (truncate) f.setTruncateFault(primary);
        else f.setFault(primary);
        await assert.rejects(
            f.run(),
            (error) => error === primary && error.cleanupError === cleanup,
        );
        assert.ok(f.events.includes("abort"));
        assert.equal(f.events.includes("remove"), false);
        assert.equal(f.entries.size, 2);
    }
});

test("ordinary fetch uses parallel helper and fallback", async () => {
    const f = fixture();
    const blob = await f.fetch("a", 1, { quiet: true });
    assert.equal(blob.size, 1);
    const failure = new Error("parallel failed");
    f.setFault(failure);
    f.client.downloadMedia = async () => new Uint8Array([1, 2]);
    const fallback = await f.fetch("a", 1, { quiet: true });
    assert.equal(fallback.size, 2);
});

test("source retains its lock after writer close and retries failed disposal", async () => {
    const held = new Set();
    const locks = {
        async request(name, options, callback) {
            if (held.has(name)) {
                assert.equal(options.ifAvailable, true);
                return callback(null);
            }
            held.add(name);
            try {
                return await callback({ name });
            } finally {
                held.delete(name);
            }
        },
    };
    const f = fixture({ split: true, locks });
    const source = await f.run();
    assert.equal(held.size, 1);
    const second = await f.run();
    assert.equal(f.entries.size, 3);
    await second.dispose();
    f.setRemoveFault(new Error("remove failed"));
    await assert.rejects(source.dispose(), /remove failed/);
    assert.equal(held.size, 0);
    assert.equal(f.entries.size, 2);
    f.setRemoveFault(undefined);
    const next = await f.run();
    assert.equal(f.entries.size, 2);
    await next.dispose();
    assert.deepEqual([...f.entries.keys()], ["unrelated"]);
    await source.dispose();
    await source.dispose();
    assert.equal(held.size, 0);
    assert.deepEqual([...f.entries.keys()], ["unrelated"]);
});
