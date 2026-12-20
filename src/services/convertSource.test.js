import test from "node:test";
import assert from "node:assert/strict";
import { createRangeReader } from "./convertSource.js";

const part = 1024 * 1024;

test("reads exact exclusive ranges across calls and multipart boundaries", async () => {
    const size = 5 * part + 7;
    const source = Uint8Array.from({ length: size }, (_, i) => i % 251);
    const record = {
        size,
        parts: [{ size: 3 * part }, { size: 2 * part + 7 }],
    };
    const calls = [];
    const read = createRangeReader(record, {
        readRange: async (file, start, end) => {
            assert.equal(file, record);
            calls.push([start, end]);
            const stop = Math.min(
                end + 1,
                size,
                (Math.floor(start / part) + 2) * part,
            );
            return { size, bytes: source.slice(start, stop).buffer };
        },
    });
    const start = part - 3;
    const end = size - 1;
    assert.deepEqual(await read(start, end), source.slice(start, end));
    assert.deepEqual(calls, [
        [start, end - 1],
        [2 * part, end - 1],
        [4 * part, end - 1],
    ]);
    assert.deepEqual(await read(size - 2, size + 10), source.slice(size - 2));
    assert.deepEqual(await read(size, size + 10), new Uint8Array(0));
    assert.deepEqual(await read(3, 3), new Uint8Array(0));
});

test("propagates read errors and rejects truncated responses", async () => {
    const error = new Error("offline");
    const read = createRangeReader(
        { size: 10 },
        {
            readRange: async () => {
                throw error;
            },
        },
    );
    await assert.rejects(read(0, 1), (caught) => caught === error);
    const truncated = createRangeReader(
        { size: 10 },
        {
            readRange: async () => ({ size: 10, bytes: new ArrayBuffer(0) }),
        },
    );
    await assert.rejects(truncated(0, 1), /File truncated/);
});
