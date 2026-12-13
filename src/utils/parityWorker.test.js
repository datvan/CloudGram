import { test } from "node:test";
import assert from "node:assert/strict";
import { createParityCoder } from "../services/parityWorker.js";
import { handleParityRequest } from "../services/parityWorker.worker.js";
import { encodeColumn, rebuildColumn, RsError } from "./rsCode.js";

const parts = () => [Uint8Array.of(1, 2, 3), Uint8Array.of(4, 5, 6)];

test("inline encode and rebuild match direct calculations", async () => {
    const coder = createParityCoder({ inline: true });
    const data = parts();
    const parity = await coder.encode(data, 2);
    assert.deepEqual(parity, encodeColumn(data, 2));
    const args = { k: 2, m: 2, parts: [null, data[1]], parity, length: 3 };
    assert.deepEqual(await coder.rebuild(args), rebuildColumn(args));
    coder.terminate();
});

test("worker protocol transfers buffers, preserves RsError and supports copying", async () => {
    const original = globalThis.Worker;
    class FakeWorker {
        postMessage(message, transfers) {
            const input = structuredClone(message, { transfer: transfers });
            queueMicrotask(() => {
                const response = handleParityRequest(input);
                const buffers = response.result
                    ? [...new Set(response.result.map((part) => part.buffer))]
                    : [];
                this.onmessage({
                    data: structuredClone(response, { transfer: buffers }),
                });
            });
        }
        terminate() {}
    }
    globalThis.Worker = FakeWorker;
    try {
        const coder = createParityCoder();
        const data = parts();
        const expected = encodeColumn(data, 1);
        const result = coder.encode(data, 1);
        assert.equal(data[0].byteLength, 0);
        assert.deepEqual(await result, expected);
        await assert.rejects(
            coder.rebuild({
                k: 2,
                m: 1,
                parts: [null, null],
                parity: [null],
                length: 3,
            }),
            (error) =>
                error instanceof RsError &&
                error.code === "TOO_MANY_ERASURES" &&
                error.missing === 3 &&
                error.m === 1,
        );
        coder.terminate();
        const copying = createParityCoder({ copy: true });
        const input = parts();
        assert.deepEqual(
            await copying.encode(input, 1),
            encodeColumn(input, 1),
        );
        assert.equal(input[0].byteLength, 3);
        copying.terminate();
        const interrupted = createParityCoder();
        const pending = interrupted.encode(parts(), 1);
        interrupted.terminate();
        await assert.rejects(pending, /terminated/);
    } finally {
        globalThis.Worker = original;
    }
});

test("terminate rejects pending and future requests", async () => {
    const coder = createParityCoder({ inline: true });
    const pending = coder.encode(parts(), 1);
    coder.terminate();
    await assert.rejects(pending, /terminated/);
    await assert.rejects(coder.encode(parts(), 1), /terminated/);
});
