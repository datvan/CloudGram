import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { Buffer } from "node:buffer";
import { ALG, hashPart, combineParts } from "./sliceIntegrity.js";
import {
    CHUNK,
    chunkCount,
    encryptedSize,
    importFileKey,
    newFileKey,
    encryptChunk,
} from "../services/fileCrypto.js";

globalThis.crypto ??= webcrypto;
const partSize = 512 * 1024;
const slices = [1, 2, 3].map((n) =>
    Uint8Array.from({ length: partSize * 2 + 31 }, (_, i) => (i + n) % 251),
);
const digest = async (bytes) =>
    combineParts(
        await Promise.all(
            Array.from({ length: Math.ceil(bytes.length / partSize) }, (_, i) =>
                hashPart(bytes.subarray(i * partSize, (i + 1) * partSize)),
            ),
        ),
    );

async function load(enabled) {
    let source = await readFile(
        new URL("./transfer.js", import.meta.url),
        "utf8",
    );
    source = source.replace(/^import\s+[\s\S]*?\s+from\s+"[^"]+";\r?\n/gm, "");
    const prelude = `
        import { hashPart, combineParts, compareSlices, ALG } from ${JSON.stringify(new URL("./sliceIntegrity.js", import.meta.url).href)};
        const SLICE_INTEGRITY = ${enabled};
        const { CHUNK, ENC_CHUNK, chunkCount, encryptedSize, importFileKey, plainRangeToCipher, decryptChunk: decryptFileChunk } = await import(${JSON.stringify(new URL("../services/fileCrypto.js", import.meta.url).href)});
        const helpers = { returnBigInt: x => x, sleep: async () => {} };
        const errors = { RPCError: class extends Error {}, FloodWaitError: class extends Error {}, FileMigrateError: class extends Error {} };
        const Request = class { constructor(fields) { Object.assign(this, fields); } };
        const File = class { constructor(bytes) { this.bytes = bytes; } };
        export { File as TestFile };
        const Api = { upload: { GetFile: Request, File } };
    `;
    return import(
        `data:text/javascript;base64,${Buffer.from(prelude + source).toString("base64")}`
    );
}

async function run({
    corrupt = false,
    missing = false,
    enabled = true,
    reverse = false,
    truncate = false,
} = {}) {
    const transfer = await load(enabled);
    const records = await Promise.all(
        slices.map(async (bytes) => ({
            size: bytes.length,
            partsHash: await digest(bytes),
            alg: ALG,
        })),
    );
    if (missing) delete records[1].partsHash;
    const actual = slices.map((bytes) => bytes.slice());
    if (corrupt) actual[1][20] ^= 1;
    if (truncate) actual[1] = actual[1].subarray(0, actual[1].length - 1);
    for (let i = 0; i < actual.length; i++) {
        const integrity = transfer.downloadIntegrity(
            records[i],
            slices[i].length,
            i + 1,
            actual.length,
        );
        const client = {
            getSender: async () => ({ isConnected: () => true }),
            invoke: async (request) => {
                if (reverse && request.offset === 0)
                    await new Promise((resolve) => setTimeout(resolve, 10));
                return {
                    bytes: actual[i].subarray(
                        request.offset,
                        request.offset + request.limit,
                    ),
                };
            },
        };
        // Give the returned object the same prototype as the test File class.
        const original = client.invoke;
        // Obtain File instances through a helper exposed in the test prelude.
        client.invoke = async (request) =>
            new transfer.TestFile((await original(request)).bytes);
        await transfer.downloadParts(
            client,
            { location: {}, dcId: 1, size: slices[i].length },
            { integrity, write: async () => {} },
        );
        await integrity?.finish();
    }
}

test("three slices pass with in-order and out-of-order chunks", async () => {
    await run();
    await run({ reverse: true });
});
test("damaged second slice stops download in either order", async () => {
    for (const reverse of [false, true])
        await assert.rejects(run({ corrupt: true, reverse }), {
            code: "SLICE_HASH_MISMATCH",
            slice: 2,
            total: 3,
            message: "Slice 2 of 3 is damaged (hash mismatch)",
        });
});
test("short reads still fail", async () =>
    assert.rejects(run({ truncate: true }), /came back short/));
test("old records and disabled flag skip hashes", async () => {
    await run({ corrupt: true, missing: true });
    await run({ corrupt: true, enabled: false });
});
test("incomplete or unaligned range is skipped", async () => {
    const { downloadIntegrity } = await load(true);
    const verifier = downloadIntegrity(
        { alg: ALG, partsHash: await digest(slices[0]) },
        slices[0].length,
        1,
        1,
    );
    await verifier.add(slices[0].subarray(10, 100), 10);
    await verifier.finish();
});

test("encrypted ranges hash stored ciphertext before decrypting", async () => {
    const transfer = await load(true);
    const enc = { ...newFileKey(), size: slices[0].length };
    const key = await importFileKey(enc);
    const pieces = await Promise.all(
        Array.from({ length: chunkCount(enc.size) }, (_, i) =>
            encryptChunk(
                key,
                enc,
                i,
                slices[0].subarray(i * CHUNK, (i + 1) * CHUNK),
                i === chunkCount(enc.size) - 1,
            ),
        ),
    );
    const cipher = new Uint8Array(encryptedSize(enc.size));
    let position = 0;
    for (const piece of pieces) {
        cipher.set(piece, position);
        position += piece.length;
    }
    const file = { location: {}, dcId: 1, size: cipher.length };
    const client = {
        getSender: async () => ({ isConnected: () => true }),
        invoke: async (request) =>
            new transfer.TestFile(
                cipher.subarray(request.offset, request.offset + request.limit),
            ),
    };
    const expected = await digest(cipher);
    for (const badHash of [false, true]) {
        const integrity = transfer.downloadIntegrity(
            { alg: ALG, partsHash: badHash ? "0".repeat(64) : expected },
            cipher.length,
            1,
            1,
        );
        for (let start = 0; start < enc.size; start += CHUNK) {
            const plain = await transfer.encryptedRange(
                client,
                file,
                enc,
                start,
                Math.min(enc.size - 1, start + CHUNK - 1),
                integrity,
            );
            assert.deepEqual(plain, slices[0].subarray(start, start + CHUNK));
        }
        if (badHash)
            await assert.rejects(integrity.finish(), {
                code: "SLICE_HASH_MISMATCH",
            });
        else await integrity.finish();
    }
    cipher[0] ^= 1;
    await assert.rejects(
        transfer.encryptedRange(client, file, enc, 0, CHUNK - 1),
    );
});

test("slice download reports mismatch and aborts its temporary output", async () => {
    const transfer = await load(true);
    const records = await Promise.all(
        slices.map(async (bytes, id) => ({
            id,
            size: bytes.length,
            alg: ALG,
            partsHash: await digest(bytes),
        })),
    );
    const data = slices.map((bytes) => bytes.slice());
    data[1][0] ^= 1;
    let aborted = false;
    const actions = [];
    const writable = {
        truncate: async () => {},
        write: async () => {},
        close: async () => {},
        abort: async () => {
            aborted = true;
        },
    };
    Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
            storage: {
                getDirectory: async () => ({
                    getDirectoryHandle: async () => ({
                        entries: async function* () {},
                        removeEntry: async () => {},
                        getFileHandle: async () => ({
                            createWritable: async () => writable,
                        }),
                    }),
                }),
            },
        },
    });
    globalThis.downloadTest = { transfer, records, actions };
    let source = await readFile(
        new URL("./downloadFile.js", import.meta.url),
        "utf8",
    );
    source = source.replace(/^import\s+[\s\S]*?\s+from\s+"[^"]+";\r?\n/gm, "");
    const prelude = `
        const { transfer, records, actions } = globalThis.downloadTest;
        const console = { log() {} };
        const { downloadIntegrity, downloadParts, encryptedRange, filePart } = transfer;
        const Api = { InputDocumentFileLocation: class { constructor(x) { Object.assign(this, x); } } };
        const getRecord = () => ({ file_id: 0, parts: records, parity: { retired: [99] } });
        const messagesOf = () => [0, 1, 2];
        const Store = { dispatch: action => actions.push(action) };
        const downloadProgress = (id, percentage) => ({ type: "DOWNLOADING", percentage });
        const completedProgress = () => ({ type: "DONE" });
        const errorProgress = (id, message) => ({ type: "ERROR", message });
        const CHUNK = 512 * 1024;
    `;
    const { fetchFile } = await import(
        `data:text/javascript;base64,${Buffer.from(prelude + source).toString("base64")}`
    );
    const client = {
        getMessages: async () =>
            records.map((record) => ({
                media: {
                    document: {
                        id: record.id,
                        size: record.size,
                        dcId: 1,
                    },
                },
            })),
        getSender: async () => ({ isConnected: () => true }),
        invoke: async (request) =>
            new transfer.TestFile(
                data[request.location.id].subarray(
                    request.offset,
                    request.offset + request.limit,
                ),
            ),
    };
    await assert.rejects(fetchFile("test", 0, { client }), {
        code: "SLICE_HASH_MISMATCH",
        slice: 2,
    });
    await assert.rejects(fetchFile("test", 99, { client }), {
        code: "SLICE_HASH_MISMATCH", slice: 2,
    });
    assert.equal(aborted, true);
    assert.equal(
        actions.at(-1).message,
        "Slice 2 of 3 is damaged (hash mismatch)",
    );
});
