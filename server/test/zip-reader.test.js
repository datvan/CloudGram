import { test } from "node:test";
import assert from "node:assert/strict";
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

test("deadline and abort terminate worker", async () => {
    let worker;
    const reader = createZipReader(new Blob(), {
        limits: { deadlineMs: 5 },
        workerFactory: () =>
            (worker = {
                postMessage() {},
                terminate() {
                    this.terminated = true;
                },
            }),
    });
    await assert.rejects(reader.list(), { code: "zip_deadline" });
    assert.equal(worker.terminated, true);
    const abort = new AbortController();
    const pending = reader.list({ signal: abort.signal });
    abort.abort();
    await assert.rejects(pending, { code: "zip_cancelled" });
    assert.equal(worker.terminated, true);
});

test("worker stream requests one chunk per pull and terminates on cancellation", async () => {
    let worker;
    const reader = createZipReader(new Blob(), {
        workerFactory: () =>
            (worker = {
                messages: [],
                terminated: false,
                postMessage(message) {
                    this.messages.push(message);
                },
                terminate() {
                    this.terminated = true;
                },
                emit(data) {
                    this.onmessage({ data });
                },
            }),
    });
    const stream = reader.extract(0);
    worker.emit({ type: "ready" });
    assert.equal(worker.messages.length, 1);
    const consumer = stream.getReader();
    const pending = consumer.read();
    await Promise.resolve();
    assert.equal(worker.messages.at(-1).type, "pull");
    worker.emit({ type: "chunk", chunk: new Uint8Array([1]) });
    assert.deepEqual((await pending).value, new Uint8Array([1]));
    await consumer.cancel();
    assert.equal(worker.terminated, true);
});
