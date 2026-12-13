import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { createOpfsSink } from "../services/opfsSink.js";
import { PART } from "../services/documentStore.js";

globalThis.crypto ??= webcrypto;

function fixture() {
    const files = new Map();
    const busy = new Set();
    let quotaError = false;
    const folder = {
        async getFileHandle(name, options = {}) {
            if (!files.has(name)) {
                if (!options.create)
                    throw new DOMException("missing", "NotFoundError");
                files.set(name, new Uint8Array());
            }
            return {
                kind: "file",
                async createWritable() {
                    let data = files.get(name);
                    return {
                        async write({ position, data: bytes }) {
                            if (quotaError)
                                throw new DOMException(
                                    "full",
                                    "QuotaExceededError",
                                );
                            const next = new Uint8Array(
                                Math.max(data.length, position + bytes.length),
                            );
                            next.set(data);
                            next.set(bytes, position);
                            data = next;
                        },
                        async close() {
                            files.set(name, data);
                        },
                    };
                },
                async getFile() {
                    return new Blob([files.get(name)]);
                },
            };
        },
        async removeEntry(name) {
            if (!files.delete(name))
                throw new DOMException("missing", "NotFoundError");
        },
        async *entries() {
            for (const name of files.keys()) yield [name, { kind: "file" }];
        },
    };
    const locks = {
        async request(name, options, callback) {
            if (busy.has(name)) {
                if (options.ifAvailable) return callback(null);
                throw new Error("lock busy");
            }
            busy.add(name);
            try {
                return await callback({ name });
            } finally {
                busy.delete(name);
            }
        },
    };
    const sink = createOpfsSink({
        root: async () => ({ getDirectoryHandle: async () => folder }),
        locks,
    });
    return { sink, files, setQuotaError: (value) => (quotaError = value) };
}

for (const length of [0, 1, PART, PART + 1, 3 * PART + 17]) {
    test(`round trip ${length} bytes`, async () => {
        const { sink } = fixture();
        const entry = await sink.open("data");
        const data = Uint8Array.from({ length }, (_, i) => i % 251);
        const split = Math.floor(length / 2);
        await entry.append(data.subarray(0, split));
        await entry.append(data.subarray(split));
        assert.equal(entry.size, length);
        const file = await entry.finalize();
        assert.equal(file.size, length);
        for (let i = 0; i <= Math.floor(length / PART); i++)
            assert.deepEqual(
                await file.readPart(i),
                data.slice(i * PART, (i + 1) * PART),
            );
        await assert.rejects(entry.append(new Uint8Array(1)), /Sink closed/);
        await entry.discard();
        await entry.discard();
        assert.deepEqual(await sink.list(), []);
    });
}

test("cleanup skips active files and removes unlocked leftovers", async () => {
    const { sink, files } = fixture();
    const active = await sink.open("same");
    const other = await sink.open("same");
    const names = await sink.list();
    assert.equal(new Set(names).size, 2);
    const stale = `leftover-${crypto.randomUUID()}`;
    files.set(stale, new Uint8Array());
    files.set("unrelated", new Uint8Array());
    assert.equal(await sink.cleanupStale(), 1);
    assert.deepEqual(new Set(await sink.list()), new Set(names));
    assert.ok(files.has("unrelated"));
    await active.finalize();
    assert.equal(await sink.cleanupStale(), 0);
    await active.discard();
    await other.discard();
});

test("quota errors map to NO_SPACE", async () => {
    const { sink, setQuotaError } = fixture();
    const entry = await sink.open("data");
    setQuotaError(true);
    await assert.rejects(entry.append(new Uint8Array(1)), { code: "NO_SPACE" });
    await entry.discard();
});

test("free space uses storage estimate and fails closed", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    try {
        const sink = fixture().sink;
        for (const [estimate, expected] of [
            [async () => ({ quota: 100, usage: 40 }), 60],
            [async () => ({ quota: 10, usage: 20 }), 0],
            [async () => ({ quota: 10 }), 0],
            [
                async () => {
                    throw new Error("unavailable");
                },
                0,
            ],
        ]) {
            Object.defineProperty(globalThis, "navigator", {
                configurable: true,
                value: { storage: { estimate } },
            });
            assert.equal(await sink.estimateFreeBytes(), expected);
        }
        Object.defineProperty(globalThis, "navigator", {
            configurable: true,
            value: {},
        });
        assert.equal(await sink.estimateFreeBytes(), 0);
    } finally {
        if (descriptor)
            Object.defineProperty(globalThis, "navigator", descriptor);
        else delete globalThis.navigator;
    }
});
