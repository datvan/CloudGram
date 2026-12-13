import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import process from "node:process";
import { setImmediate } from "node:timers";
import { createMemoryDocumentStore } from "./testing/memoryDocumentStore.js";
import { createMemorySink } from "./testing/memorySink.js";
import { createParityCoder } from "../services/parityWorker.js";
import { DocumentStoreError, PART } from "../services/documentStore.js";
import { ALG, hashPart, combineParts } from "./sliceIntegrity.js";
import { rebuildColumn } from "./rsCode.js";

const source = await readFile(
    new URL("../services/protectPass.js", import.meta.url),
    "utf8",
);
async function load(enabled = true) {
    const code = source
        .replace(
            'import { PARITY, SLICE_INTEGRITY } from "../config/features.js";',
            `const PARITY = ${enabled}, SLICE_INTEGRITY = ${enabled};`,
        )
        .replaceAll(
            /from "(\.\.\/utils\/[^"]+|\.\/[^"]+)"/g,
            (_, path) =>
                `from "${new URL(path, new URL("../services/protectPass.js", import.meta.url)).href}"`,
        );
    return import(`data:text/javascript,${encodeURIComponent(code)}`);
}
const { runProtectPass } = await load();
const coder = createParityCoder({ inline: true });
const uuid = "12345678-1234-4123-8123-123456789abc";
async function fixture(withHashes = true) {
    const store = createMemoryDocumentStore();
    const bytes = [PART + 17, PART + 5, 79].map((size, n) =>
        Uint8Array.from({ length: size }, (_, i) => (i * (n + 3) + n) % 256),
    );
    const parts = [];
    for (const data of bytes) {
        const id = store.seed(data);
        const hashes = [];
        for (let at = 0; at < data.length; at += PART)
            hashes.push(await hashPart(data.subarray(at, at + PART)));
        parts.push({
            id,
            size: data.length,
            ...(withHashes
                ? { partsHash: await combineParts(hashes), alg: ALG }
                : {}),
        });
    }
    const sink = createMemorySink();
    return {
        bytes,
        store,
        sink,
        args: {
            record: { parts },
            store,
            coder,
            openSink: sink.open,
            m: 1,
            estimateFreeBytes: async () => Infinity,
            uuid,
        },
    };
}

for (const m of [1, 2])
    test(`rebuild every ${m}-shard erasure with unequal sizes`, async () => {
        const f = await fixture();
        let outstanding = 0,
            peak = 0;
        const read = f.store.readPart;
        f.store.readPart = async (...args) => {
            outstanding++;
            peak = Math.max(peak, outstanding);
            try {
                return await read(...args);
            } finally {
                outstanding--;
            }
        };
        const trackedCoder = {
            async encode(column, level) {
                const parity = await coder.encode(column, level);
                return parity;
            },
        };
        const result = await runProtectPass({
            ...f.args,
            coder: trackedCoder,
            m,
        });
        assert.ok(peak <= 6);
        assert.deepEqual(result.dataHashSource, ["upload", "upload", "upload"]);
        const all = [
            ...f.bytes,
            ...(await Promise.all(
                result.parityFiles.map(async (file) => {
                    const out = new Uint8Array(file.size);
                    for (let p = 0; p * PART < file.size; p++)
                        out.set(await file.readPart(p), p * PART);
                    return out;
                }),
            )),
        ];
        for (let a = 0; a < all.length; a++)
            for (let b = m === 1 ? all.length : a + 1; b <= all.length; b++) {
                if (m === 2 && b === all.length) continue;
                const erased = new Set([a, ...(m === 2 ? [b] : [])]);
                const rebuilt = all.map((item) => new Uint8Array(item.length));
                for (let p = 0; p * PART < result.shardSize; p++) {
                    const length = Math.min(PART, result.shardSize - p * PART);
                    const columns = all.map((item, i) =>
                        erased.has(i)
                            ? null
                            : item.slice(p * PART, p * PART + length),
                    );
                    const data = rebuildColumn({
                        k: 3,
                        m,
                        parts: columns.slice(0, 3),
                        parity: columns.slice(3),
                        length,
                    });
                    const parity = await coder.encode(data, m);
                    [...data, ...parity].forEach((part, i) => {
                        if (p * PART < rebuilt[i].length)
                            rebuilt[i].set(
                                part.subarray(0, rebuilt[i].length - p * PART),
                                p * PART,
                            );
                    });
                }
                for (const i of erased) assert.deepEqual(rebuilt[i], all[i]);
            }
    });

test("damage, missing slices, mismatch and abort discard sinks", async () => {
    for (const mode of ["flip", "missing", "size", "hash", "abort"]) {
        const f = await fixture();
        let discards = 0;
        f.args.openSink = (name) => {
            const sink = f.sink.open(name);
            const discard = sink.discard;
            sink.discard = async () => {
                discards++;
                await discard();
            };
            return sink;
        };
        const controller = new AbortController();
        if (mode === "flip") f.store.flipByte(f.args.record.parts[0].id, 0);
        if (mode === "missing") f.store.remove(f.args.record.parts[0].id);
        if (mode === "size") f.store.truncate(f.args.record.parts[0].id, 3);
        if (mode === "hash") f.args.record.parts[1].partsHash = "wrong";
        if (mode === "abort") {
            f.args.signal = controller.signal;
            f.args.onProgress = () => controller.abort();
        }
        await assert.rejects(runProtectPass(f.args), (error) =>
            mode === "abort"
                ? error.name === "AbortError"
                : error.code === "SOURCE_DAMAGED" &&
                  error.badSlices.includes(mode === "hash" ? 2 : 1),
        );
        assert.equal(f.sink.list().length, 0);
        if (["flip", "hash", "abort"].includes(mode)) assert.equal(discards, 1);
    }
});

test("readback hashes and all preflight and store errors", async () => {
    const f = await fixture(false);
    assert.deepEqual((await runProtectPass(f.args)).dataHashSource, [
        "readback",
        "readback",
        "readback",
    ]);
    const cases = [
        [{ record: { parts: [] } }, "NOT_SPLIT"],
        [{ m: 3 }, "BAD_LEVEL"],
        [{ record: { parts: Array(255).fill({}) } }, "TOO_MANY"],
        [{ estimateFreeBytes: async () => 0 }, "NO_SPACE"],
        [
            {
                record: {
                    ...f.args.record,
                    parity: {
                        v: 1,
                        alg: "rs256-cauchy",
                        k: 3,
                        m: 1,
                        partSize: PART,
                        shardSize: 1,
                        uuid,
                        parts: [{ id: 1, size: 1 }],
                        indexId: 2,
                    },
                },
            },
            "ALREADY",
        ],
    ];
    for (const [override, code] of cases)
        await assert.rejects(runProtectPass({ ...f.args, ...override }), {
            code,
        });
    for (const code of ["OFFLINE", "MISSING"]) {
        f.store.failNext("getDocuments", new DocumentStoreError(code));
        await assert.rejects(runProtectPass(f.args), { code });
    }
    const disabled = await load(false);
    await assert.rejects(disabled.runProtectPass(f.args), { code: "DISABLED" });
});

function windowFixture({ fail = false, controller } = {}) {
    const sizes = [41 * PART + 17, 40 * PART + 5, 39 * PART + 79];
    const parts = sizes.map((size, i) => ({ id: i + 1, size }));
    let outstanding = 0,
        peak = 0,
        processed = 0,
        maxBuffered = 0;
    let failed = false,
        readsAfterStop = 0,
        discards = 0;
    const seenSignals = [];
    const sink = createMemorySink();
    const store = {
        async getDocuments() {
            return parts;
        },
        async readPart(id, p, { signal }) {
            if (failed || signal?.aborted) readsAfterStop++;
            seenSignals.push(signal);
            outstanding++;
            peak = Math.max(peak, outstanding);
            maxBuffered = Math.max(maxBuffered, p - processed + 1);
            try {
                await new Promise((resolve) =>
                    setTimeout(resolve, (6 - (p % 6)) % 6),
                );
                if (fail && p === 17) {
                    failed = true;
                    throw new Error(`read failure ${id}`);
                }
                const length = Math.min(PART, sizes[id - 1] - p * PART);
                return new Uint8Array(length).fill((p * 7 + id) % 256);
            } finally {
                outstanding--;
            }
        },
    };
    return {
        args: {
            record: { parts },
            store,
            coder,
            m: 1,
            uuid,
            signal: controller?.signal,
            estimateFreeBytes: async () => Infinity,
            openSink(name) {
                const target = sink.open(name);
                const discard = target.discard;
                target.discard = async () => {
                    discards++;
                    await discard();
                };
                return target;
            },
            onProgress() {
                processed++;
                if (controller && processed === 5) controller.abort();
            },
        },
        stats: () => ({
            peak,
            maxBuffered,
            readsAfterStop,
            discards,
            outstanding,
            seenSignals,
        }),
        sink,
    };
}

test("read-ahead preserves bytes and hashes under reversed completion and stays bounded", async () => {
    let reference;
    for (const readAhead of [1, 6, 16]) {
        const f = windowFixture();
        const result = await runProtectPass({ ...f.args, readAhead });
        const parity = [];
        for (let p = 0; p * PART < result.shardSize; p++)
            parity.push(await result.parityFiles[0].readPart(p));
        const output = {
            ...result,
            discard: undefined,
            parityFiles: result.parityFiles.map(({ ordinal, size }) => ({
                ordinal,
                size,
            })),
            parity,
        };
        if (reference) assert.deepEqual(output, reference);
        else reference = output;
        const { peak, maxBuffered } = f.stats();
        assert.ok(peak <= readAhead * 3, `peak ${peak}`);
        assert.ok(maxBuffered <= readAhead + 1, `buffered ${maxBuffered}`);
    }
});

test("successful pass releases all sinks once", async () => {
    const f = await fixture();
    const result = await runProtectPass({ ...f.args, m: 2 });
    assert.equal(f.sink.list().length, 2);
    await result.discard();
    await result.discard();
    assert.equal(f.sink.list().length, 0);
});

test("read failure drains window and discards sinks without unhandled rejection", async () => {
    const f = windowFixture({ fail: true });
    const unhandled = [];
    const listener = (error) => unhandled.push(error);
    process.on("unhandledRejection", listener);
    try {
        await assert.rejects(
            runProtectPass({ ...f.args, readAhead: 6 }),
            /read failure 1/,
        );
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(unhandled, []);
        assert.equal(f.stats().outstanding, 0);
        assert.equal(f.stats().readsAfterStop, 0);
        assert.equal(f.stats().discards, 1);
        assert.equal(f.sink.list().length, 0);
    } finally {
        process.off("unhandledRejection", listener);
    }
});

test("abort stops new reads and discards sinks", async () => {
    const controller = new AbortController();
    const f = windowFixture({ controller });
    await assert.rejects(runProtectPass({ ...f.args, readAhead: 6 }), {
        name: "AbortError",
    });
    const stats = f.stats();
    assert.equal(stats.readsAfterStop, 0);
    assert.equal(stats.outstanding, 0);
    assert.ok(
        stats.seenSignals.every((signal) => signal === controller.signal),
    );
    assert.equal(stats.discards, 1);
    assert.equal(f.sink.list().length, 0);
});
