import { test } from "node:test";
import assert from "node:assert/strict";
import { Worker as NodeWorker } from "node:worker_threads";
import { BlobWriter, TextReader, ZipWriter } from "@zip.js/zip.js";
import { openZip } from "../../src/services/archive/zipCore.js";
import { createZipReader } from "../../src/services/archive/zipReader.js";
import { planArchiveEntries } from "../../src/services/archive/extractPlan.js";

async function fixture(items, options = {}) {
    const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
    for (const [name, value, settings = {}] of items)
        await writer.add(name, new TextReader(value), {
            ...options,
            ...settings,
        });
    return writer.close();
}

async function contents(zip, id, options) {
    const chunks = [];
    await zip.extract(id, (chunk) => chunks.push(chunk), options);
    return new TextDecoder().decode(await new Blob(chunks).arrayBuffer());
}

test("passes ZIP types to the planner without accepting special entries", async () => {
    const mode = (value) => ({ externalFileAttributes: (value << 16) >>> 0 });
    const zip = await openZip(
        await fixture([
            ["file", "x", mode(0o100644)],
            ["folder/", "", mode(0o040755)],
            [
                "dos",
                "",
                { externalFileAttributes: 0x10, msDosCompatible: true },
            ],
            ["zero", "x", mode(0)],
            ["link", "x", mode(0o120777)],
            ["link-dir/", "", mode(0o120777)],
            ["fifo", "", mode(0o010644)],
            ["character", "", mode(0o020644)],
            ["block", "", mode(0o060644)],
            ["socket", "", mode(0o140644)],
            ["conflict/", "", mode(0o100644)],
        ]),
    );
    assert.deepEqual(
        zip.entries.map(({ directory, symlink, type }) => [
            directory,
            symlink,
            type,
        ]),
        [
            [false, false, "file"],
            [true, false, "directory"],
            [true, false, undefined],
            [false, false, undefined],
            [false, true, "unsupported"],
            [true, true, "unsupported"],
            [false, false, "unsupported"],
            [false, false, "unsupported"],
            [false, false, "unsupported"],
            [false, false, "unsupported"],
            [true, false, "file"],
        ],
    );
    const { outcomes } = planArchiveEntries(zip.entries);
    assert.deepEqual(
        outcomes.map(({ status, reason }) => [status, reason]),
        [
            ...Array.from({ length: 4 }, () => ["accepted", undefined]),
            ...Array.from({ length: 7 }, () => [
                "rejected",
                "unsupported_type",
            ]),
        ],
    );
    await zip.close();
});

test("lists raw untrusted paths and extracts stored, deflate and ZIP64", async () => {
    const blob = await fixture([
        ["../x", "stored", { level: 0 }],
        ["/abs", "deflated text", { zip64: true }],
    ]);
    const zip = await openZip(blob);
    assert.deepEqual(
        zip.entries.map(({ id, name, nameUntrusted }) => [
            id,
            name,
            nameUntrusted,
        ]),
        [
            [0, "../x", true],
            [1, "/abs", true],
        ],
    );
    assert.equal(await contents(zip, 0), "stored");
    assert.equal(await contents(zip, 1), "deflated text");
    await zip.close();
});

test("password and CRC failures are clear", async () => {
    const encrypted = await openZip(
        await fixture([["secret", "hello"]], { password: "right" }),
    );
    assert.equal(encrypted.entries[0].encrypted, true);
    await assert.rejects(contents(encrypted, 0), { code: "zip_password" });
    await assert.rejects(contents(encrypted, 0, { password: "wrong" }), {
        code: "zip_password",
    });
    assert.equal(await contents(encrypted, 0, { password: "right" }), "hello");
    await encrypted.close();
    const bytes = new Uint8Array(
        await (await fixture([["data", "hello", { level: 0 }]])).arrayBuffer(),
    );
    const index = bytes.findIndex(
        (_, i) =>
            new TextDecoder().decode(bytes.subarray(i, i + 5)) === "hello",
    );
    assert.ok(index > 0);
    bytes[index] ^= 1;
    const damaged = await openZip(new Blob([bytes]));
    await assert.rejects(contents(damaged, 0), { code: "zip_crc" });
    await damaged.close();
});

test("password preflight checks every encrypted entry before extraction", async () => {
    const zip = await openZip(
        await fixture([
            ["plain", "plain"],
            ["secret", "hello", { password: "right" }],
            ["other", "world", { password: "different" }],
        ]),
    );
    try {
        await assert.rejects(zip.checkPassword("wrong"), {
            code: "zip_password",
        });
        await assert.rejects(zip.checkPassword("right"), {
            code: "zip_password",
        });
    } finally {
        await zip.close();
    }
    const valid = await openZip(
        await fixture([
            ["plain", "plain"],
            ["secret", "hello", { password: "right" }],
        ]),
    );
    try {
        await valid.checkPassword("right");
        assert.equal(await contents(valid, 1, { password: "right" }), "hello");
    } finally {
        await valid.close();
    }
});

test("advertised limits reject entries, size and compression ratio", async () => {
    const blob = await fixture([
        ["a", "a".repeat(1000)],
        ["b", "b"],
    ]);
    await assert.rejects(openZip(blob, { maxEntries: 1 }), {
        code: "zip_entries_limit",
    });
    await assert.rejects(openZip(blob, { maxBytes: 999 }), {
        code: "zip_size_limit",
    });
    await assert.rejects(openZip(blob, { maxRatio: 2 }), {
        code: "zip_ratio_limit",
    });
});

test("preflight bounds central directory reads and rejects forged metadata", async () => {
    const original = new Uint8Array(
        await (await fixture([["a", "x"]])).arrayBuffer(),
    );
    const end = original.length - 22;
    const mutated = (change) => {
        const bytes = original.slice();
        change(new DataView(bytes.buffer));
        const blob = new Blob([bytes]);
        const reads = [];
        return {
            size: blob.size,
            reads,
            slice(start, stop) {
                reads.push(stop - start);
                return blob.slice(start, stop);
            },
        };
    };
    const giantSize = mutated((view) =>
        view.setUint32(end + 12, 0xfffffffe, true),
    );
    await assert.rejects(openZip(giantSize), { code: "zip_directory_limit" });
    assert.ok(giantSize.reads.every((length) => length <= 65557));
    const giantCount = mutated((view) => {
        view.setUint16(end + 8, 6000, true);
        view.setUint16(end + 10, 6000, true);
    });
    await assert.rejects(openZip(giantCount), { code: "zip_entries_limit" });
    assert.ok(giantCount.reads.every((length) => length <= 65557));
    await assert.rejects(
        openZip(new Blob([original]), { maxCentralDirectoryBytes: 1 }),
        {
            code: "zip_directory_limit",
        },
    );
    const multiDisk = mutated((view) => view.setUint16(end + 4, 1, true));
    await assert.rejects(openZip(multiDisk), { code: "zip_invalid" });
});

test("rejects sparse gaps before any large read", async () => {
    for (const zip64 of [false, true]) {
        const size = 3 * 1024 ** 3;
        const tail = new Uint8Array(zip64 ? 98 : 22);
        const view = new DataView(tail.buffer);
        const end = tail.length - 22;
        view.setUint32(end, 0x06054b50, true);
        view.setUint16(end + 8, 1, true);
        view.setUint16(end + 10, 1, true);
        view.setUint32(end + 12, 46, true);
        if (zip64) {
            view.setUint32(end + 16, 0xffffffff, true);
            view.setUint32(0, 0x06064b50, true);
            view.setBigUint64(4, 44n, true);
            view.setBigUint64(24, 1n, true);
            view.setBigUint64(32, 1n, true);
            view.setBigUint64(40, 46n, true);
            view.setUint32(56, 0x07064b50, true);
            view.setBigUint64(64, BigInt(size - tail.length), true);
            view.setUint32(72, 1, true);
        }
        const reads = [];
        const sparse = {
            size,
            slice(start, stop) {
                const length = stop - start;
                reads.push(length);
                assert.ok(length <= 65557, "unexpected large slice");
                const bytes = new Uint8Array(length);
                const tailStart = size - tail.length;
                if (stop > tailStart)
                    bytes.set(
                        tail.subarray(
                            Math.max(start, tailStart) - tailStart,
                            stop - tailStart,
                        ),
                        Math.max(0, tailStart - start),
                    );
                return new Blob([bytes]);
            },
        };
        await assert.rejects(openZip(sparse), { code: "zip_invalid" });
        assert.ok(reads.length > 0 && reads.every((length) => length <= 65557));
    }
});

test("accepts self-extracting prefix with adjusted directory offset", async () => {
    const original = new Uint8Array(
        await (await fixture([["a", "content"]])).arrayBuffer(),
    );
    const prefix = new Uint8Array(16);
    const bytes = new Uint8Array(prefix.length + original.length);
    bytes.set(original, prefix.length);
    const view = new DataView(bytes.buffer);
    const end = bytes.length - 22;
    const directory = view.getUint32(end + 16, true) + prefix.length;
    view.setUint32(end + 16, directory, true);
    view.setUint32(
        directory + 42,
        view.getUint32(directory + 42, true) + prefix.length,
        true,
    );
    const zip = await openZip(new Blob([bytes]));
    assert.equal(await contents(zip, 0), "content");
    await zip.close();
});

test("preflight validates ZIP64 locator and record before reading", async () => {
    const writer = new ZipWriter(new BlobWriter(), {
        useWebWorkers: false,
        zip64: true,
    });
    await writer.add("a", new TextReader("zip64"));
    const bytes = new Uint8Array(await (await writer.close()).arrayBuffer());
    const end = bytes.length - 22;
    const locator = end - 20;
    const view = new DataView(bytes.buffer);
    assert.equal(view.getUint32(locator, true), 0x07064b50);
    const record = Number(view.getBigUint64(locator + 8, true));
    const valid = await openZip(new Blob([bytes]));
    assert.equal(await contents(valid, 0), "zip64");
    await valid.close();
    for (const change of [
        (v) => v.setBigUint64(locator + 8, 2n ** 53n, true),
        (v) => v.setBigUint64(locator + 8, BigInt(locator), true),
        (v) => v.setBigUint64(record + 4, 0xffffffffffffffffn, true),
        (v) => v.setBigUint64(record + 48, 2n ** 53n, true),
        (v) => v.setUint32(locator + 16, 2, true),
    ]) {
        const copy = bytes.slice();
        change(new DataView(copy.buffer));
        await assert.rejects(openZip(new Blob([copy])), {
            code: "zip_invalid",
        });
    }
});

test("rejects forged advertised size during extraction", async () => {
    const bytes = new Uint8Array(
        await (
            await fixture([["a", "1234567890", { level: 0 }]])
        ).arrayBuffer(),
    );
    const central = bytes.findIndex(
        (_, i) =>
            bytes[i] === 0x50 &&
            bytes[i + 1] === 0x4b &&
            bytes[i + 2] === 1 &&
            bytes[i + 3] === 2,
    );
    assert.ok(central > 0);
    new DataView(bytes.buffer).setUint32(central + 24, 1, true);
    const zip = await openZip(new Blob([bytes]));
    await assert.rejects(contents(zip, 0), { code: "zip_size_limit" });
    await zip.close();
});

function fakeWorkerFactory(workers) {
    return () => {
        const worker = {
            messages: [],
            terminations: 0,
            postMessage(message) {
                this.messages.push(message);
            },
            terminate() {
                this.terminations++;
            },
            emit(
                data,
                requestId = this.messages.findLast((m) => m.type === "start")
                    .requestId,
            ) {
                this.onmessage?.({ data: { ...data, requestId } });
            },
        };
        workers.push(worker);
        return worker;
    };
}

function realWorkerFactory(workers) {
    return () => {
        const moduleUrl = new URL(
            "../../src/workers/zipWorker.js",
            import.meta.url,
        ).href;
        const thread = new NodeWorker(
            `const { parentPort } = require("node:worker_threads");
             globalThis.self = {
                 postMessage: (data, transfers) => parentPort.postMessage(data, transfers),
             };
             import(${JSON.stringify(moduleUrl)}).then(() => {
                 parentPort.on("message", data => self.onmessage({ data }));
             });`,
            { eval: true },
        );
        const worker = {
            terminations: 0,
            postMessage: (message) => thread.postMessage(message),
            terminate() {
                this.terminations++;
                void thread.terminate();
            },
        };
        thread.on("message", (data) => worker.onmessage?.({ data }));
        thread.on("error", (error) => worker.onerror?.(error));
        thread.on("messageerror", (error) => worker.onmessageerror?.(error));
        workers.push(worker);
        return worker;
    };
}

async function streamBytes(stream) {
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

test("one real worker lists and extracts multiple entries byte accurately", async (t) => {
    const values = [
        "stored\u0000bytes",
        "deflated data ".repeat(20000),
        "last entry",
    ];
    const blob = await fixture(
        values.map((value, index) => [
            `${index}.txt`,
            value,
            { level: index === 0 ? 0 : 6 },
        ]),
    );
    const workers = [];
    const reader = createZipReader(blob, {
        limits: { maxRatio: 1000 },
        workerFactory: realWorkerFactory(workers),
    });
    t.after(() => reader.close());
    const entries = await reader.list();
    for (const entry of entries)
        assert.deepEqual(
            await streamBytes(reader.extract(entry.id)),
            new TextEncoder().encode(values[entry.id]),
        );
    // Repeat an entry after subsequent extractions: cached readers must remain reusable.
    assert.deepEqual(
        await streamBytes(reader.extract(0)),
        new TextEncoder().encode(values[0]),
    );
    assert.equal(workers.length, 1);
    assert.equal(workers[0].terminations, 0);
    reader.close();
    reader.close();
    assert.equal(workers[0].terminations, 1);
    await assert.rejects(reader.list(), { code: "zip_closed" });
    await assert.rejects(streamBytes(reader.extract(0)), {
        code: "zip_closed",
    });
    assert.equal(workers.length, 1);
});

test("real worker preserves password preflight and terminal errors", async (t) => {
    const blob = await fixture([
        ["first", "secret one", { password: "first" }],
        ["second", "secret two", { password: "second" }],
    ]);
    const workers = [];
    const reader = createZipReader(blob, {
        workerFactory: realWorkerFactory(workers),
    });
    t.after(() => reader.close());
    await assert.rejects(reader.list({ password: "first" }), {
        code: "zip_password",
    });
    assert.equal(workers[0].terminations, 1);
    await assert.rejects(reader.list({ password: "second" }), {
        code: "zip_closed",
    });
    assert.equal(workers.length, 1);

    const validBlob = await fixture([
        ["secret", "correct bytes", { password: "correct" }],
    ]);
    const valid = createZipReader(validBlob, {
        workerFactory: realWorkerFactory(workers),
    });
    t.after(() => valid.close());
    await valid.list({ password: "correct" });
    assert.equal(
        new TextDecoder().decode(
            await streamBytes(valid.extract(0, { password: "correct" })),
        ),
        "correct bytes",
    );
    await assert.rejects(streamBytes(valid.extract(0, { password: "wrong" })), {
        code: "zip_password",
    });
    assert.equal(workers[1].terminations, 1);
});

test("deadline and abort terminate the session without worker recreation", async () => {
    for (const kind of ["deadline", "abort", "pre-abort"]) {
        const workers = [];
        const reader = createZipReader(new Blob(), {
            limits: { deadlineMs: 5 },
            workerFactory: fakeWorkerFactory(workers),
        });
        const abort = new AbortController();
        if (kind === "pre-abort") abort.abort();
        const pending = reader.list({ signal: abort.signal });
        if (kind === "abort") abort.abort();
        await assert.rejects(pending, {
            code: kind === "deadline" ? "zip_deadline" : "zip_cancelled",
        });
        assert.equal(workers.length, kind === "pre-abort" ? 0 : 1);
        if (workers.length) assert.equal(workers[0].terminations, 1);
        await assert.rejects(reader.list(), { code: "zip_closed" });
        reader.close();
    }
});

test("busy rejection and stale replies cannot complete a later operation", async () => {
    const workers = [];
    const reader = createZipReader(new Blob(), {
        workerFactory: fakeWorkerFactory(workers),
    });
    const listing = reader.list();
    const worker = workers[0];
    const firstId = worker.messages[0].requestId;
    await assert.rejects(reader.list(), { code: "zip_busy" });
    await assert.rejects(streamBytes(reader.extract(0)), { code: "zip_busy" });
    worker.emit({ type: "entries", entries: [{ id: 0 }] });
    assert.deepEqual(await listing, [{ id: 0 }]);
    const consumer = reader.extract(0).getReader();
    const pending = consumer.read();
    worker.emit({ type: "done" }, firstId);
    worker.emit(
        { type: "error", code: "zip_invalid", message: "stale" },
        firstId,
    );
    worker.emit({ type: "ready" });
    await Promise.resolve();
    assert.equal(worker.messages.at(-1).type, "pull");
    worker.emit({ type: "chunk", chunk: new Uint8Array([1, 2]) });
    assert.deepEqual((await pending).value, new Uint8Array([1, 2]));
    worker.emit({ type: "done" });
    assert.equal((await consumer.read()).done, true);
    assert.equal(workers.length, 1);
    assert.equal(
        worker.messages.filter((m) => m.type === "start" && "blob" in m).length,
        1,
    );
    reader.close();
    assert.equal(worker.terminations, 1);
});

test("worker stream waits for demand and cancellation closes the session", async () => {
    const workers = [];
    const reader = createZipReader(new Blob(), {
        workerFactory: fakeWorkerFactory(workers),
    });
    const stream = reader.extract(0);
    const worker = workers[0];
    worker.emit({ type: "ready" });
    assert.equal(worker.messages.length, 1);
    const consumer = stream.getReader();
    const pending = consumer.read();
    await Promise.resolve();
    assert.equal(worker.messages.at(-1).type, "pull");
    worker.emit({ type: "chunk", chunk: new Uint8Array([1]) });
    assert.deepEqual((await pending).value, new Uint8Array([1]));
    worker.emit({ type: "ready" });
    assert.equal(worker.messages.length, 2);
    await consumer.cancel();
    assert.equal(worker.terminations, 1);
    await assert.rejects(reader.list(), { code: "zip_closed" });
});

test("close and worker failures reject pending lists and stream reads", async () => {
    for (const operation of ["list", "extract"])
        for (const failure of [
            "close",
            "onerror",
            "onmessageerror",
            "abort",
            "deadline",
        ]) {
            const workers = [];
            const reader = createZipReader(new Blob(), {
                limits: { deadlineMs: failure === "deadline" ? 5 : 120000 },
                workerFactory: fakeWorkerFactory(workers),
            });
            const abort = new AbortController();
            const pending =
                operation === "list"
                    ? reader.list({ signal: abort.signal })
                    : reader
                          .extract(0, { signal: abort.signal })
                          .getReader()
                          .read();
            const worker = workers[0];
            if (failure === "close") reader.close();
            else if (failure === "abort") abort.abort();
            else if (failure !== "deadline") worker[failure]();
            await assert.rejects(pending, {
                code:
                    failure === "close"
                        ? "zip_closed"
                        : failure === "abort"
                        ? "zip_cancelled"
                        : failure === "deadline"
                        ? "zip_deadline"
                        : "zip_worker",
            });
            assert.equal(worker.terminations, 1);
            assert.equal(worker.onmessage, null);
            await assert.rejects(reader.list(), { code: "zip_closed" });
            reader.close();
            assert.equal(workers.length, 1);
            assert.equal(worker.terminations, 1);
        }
});

test("real worker preserves CRC and advertised size limits", async (t) => {
    const blob = await fixture([["data", "hello", { level: 0 }]]);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const index = bytes.findIndex(
        (_, i) =>
            new TextDecoder().decode(bytes.subarray(i, i + 5)) === "hello",
    );
    assert.ok(index > 0);
    bytes[index] ^= 1;
    const workers = [];
    const damaged = createZipReader(new Blob([bytes]), {
        workerFactory: realWorkerFactory(workers),
    });
    t.after(() => damaged.close());
    await damaged.list();
    await assert.rejects(streamBytes(damaged.extract(0)), { code: "zip_crc" });
    assert.equal(workers[0].terminations, 1);
    const limited = createZipReader(blob, {
        limits: { maxBytes: 4 },
        workerFactory: realWorkerFactory(workers),
    });
    t.after(() => limited.close());
    await assert.rejects(limited.list(), { code: "zip_size_limit" });
    assert.equal(workers[1].terminations, 1);
});

test("close before use and startup failures never recreate a worker", async () => {
    const workers = [];
    const unused = createZipReader(new Blob(), {
        workerFactory: fakeWorkerFactory(workers),
    });
    unused.close();
    await assert.rejects(unused.list(), { code: "zip_closed" });
    assert.equal(workers.length, 0);
    for (const failure of ["factory", "postMessage"]) {
        let attempts = 0;
        let terminations = 0;
        const reader = createZipReader(new Blob(), {
            workerFactory() {
                attempts++;
                if (failure === "factory") throw new Error("unavailable");
                return {
                    postMessage() {
                        throw new Error("cannot clone");
                    },
                    terminate() {
                        terminations++;
                    },
                };
            },
        });
        await assert.rejects(reader.list(), { code: "zip_worker" });
        await assert.rejects(reader.list(), { code: "zip_closed" });
        assert.equal(attempts, 1);
        assert.equal(terminations, failure === "factory" ? 0 : 1);
    }
});
