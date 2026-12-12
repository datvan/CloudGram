import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { Buffer } from "node:buffer";
import { hashPart, combineParts } from "./sliceIntegrity.js";

globalThis.crypto ??= webcrypto;

// Load the real transfer module with browser and GramJS imports replaced by
// test doubles; Node cannot resolve the application's Vite-only imports.
async function transfer(enabled) {
    let source = await readFile(
        new URL("./transfer.js", import.meta.url),
        "utf8",
    );
    source = source.replace(/^import\s+[\s\S]*?\s+from\s+"[^"]+";\r?\n/gm, "");
    const prelude = `
        import { hashPart, combineParts, ALG } from ${JSON.stringify(new URL("./sliceIntegrity.js", import.meta.url).href)};
        const SLICE_INTEGRITY = ${enabled};
        const Buffer = globalThis.Buffer;
        const helpers = { generateRandomLong: () => 123, sleep: async () => {} };
        const errors = { RPCError: class extends Error {}, FloodWaitError: class extends Error {} };
        const Input = class { constructor(fields) { Object.assign(this, fields); } };
        const Api = { upload: { SaveFilePart: Input, SaveBigFilePart: Input }, InputFile: Input, InputFileBig: Input };
    `;
    return import(
        `data:text/javascript;base64,${Buffer.from(prelude + source).toString("base64")}`
    );
}

const partSize = 512 * 1024;
const bytes = Uint8Array.from(
    { length: partSize * 3 + 11 },
    (_, i) => (i * 17 + Math.floor(i / partSize)) % 256,
);
const file = new Blob([bytes]);
file.name = "test.bin";
const expected = async () =>
    combineParts(
        await Promise.all(
            Array.from({ length: 4 }, (_, i) =>
                hashPart(bytes.subarray(i * partSize, (i + 1) * partSize)),
            ),
        ),
    );

function sender() {
    const attempts = new Map();
    const completed = [];
    return {
        attempts,
        completed,
        session: { dcId: 1 },
        getSender: async () => ({ isConnected: () => true }),
        async invoke(request) {
            const index = request.filePart;
            attempts.set(index, (attempts.get(index) ?? 0) + 1);
            if (index === 1 && attempts.get(index) === 1)
                throw new Error("retry");
            await new Promise((resolve) =>
                setTimeout(resolve, (3 - index) * 5),
            );
            completed.push(index);
        },
    };
}

test("direct upload hashes ordered stored parts despite retries and out-of-order completion", async () => {
    const { uploadParts } = await transfer(true);
    const client = sender();
    const result = await uploadParts(client, file);
    assert.equal(result.partsHash, await expected());
    assert.equal(result.alg, "sha256-parts-512k");
    assert.equal(client.attempts.get(1), 2);
    assert.notDeepEqual(client.completed, [0, 1, 2, 3]);
});

test("disabled flag preserves return and resume shape", async () => {
    const { uploadParts } = await transfer(false);
    const resume = {};
    const result = await uploadParts(sender(), file, { resume });
    assert.equal("partsHash" in result, false);
    assert.equal("alg" in result, false);
    assert.equal("partHashes" in resume, false);
});

test("resume uses saved hashes and refuses incomplete digest", async () => {
    const { uploadParts } = await transfer(true);
    const saved = {};
    await uploadParts(sender(), file, { resume: saved });
    for (const missing of [false, true]) {
        const partHashes = [...saved.partHashes];
        if (missing) partHashes[0] = undefined;
        const resume = { fileId: 123, done: new Set([0, 1]), partHashes };
        const result = await uploadParts(sender(), file, { resume });
        assert.equal(result.partsHash, missing ? undefined : await expected());
    }
});
