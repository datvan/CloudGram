import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { hashBlobCore } from "../../src/workers/hashCore.js";
import { hashBlob } from "../../src/services/fileHash.js";

test("SHA-256 vectors and chunked large Blob", async () => {
    for (const [input, expected] of [
        [
            "",
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        ],
        [
            "abc",
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        ],
    ]) {
        assert.equal(await hashBlobCore(new Blob([input])), expected);
    }
    const data = Buffer.alloc(65 * 1024 * 1024 + 17, 42);
    const progress = [];
    assert.equal(
        await hashBlobCore(new Blob([data]), (value) => progress.push(value)),
        createHash("sha256").update(data).digest("hex"),
    );
    assert.equal(progress.at(-1), 1);
    assert.ok(progress.length > 64);
});

test("abort terminates worker and rejects", async () => {
    const original = globalThis.Worker;
    let worker;
    globalThis.Worker = class {
        constructor() {
            worker = this;
        }
        postMessage() {}
        terminate() {
            this.terminated = true;
        }
    };
    try {
        const controller = new AbortController();
        const result = hashBlob(new Blob(["abc"]), {
            signal: controller.signal,
        });
        controller.abort();
        await assert.rejects(result, { name: "AbortError" });
        assert.equal(worker.terminated, true);
    } finally {
        globalThis.Worker = original;
    }
});
