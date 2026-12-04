import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import vm from "node:vm";

async function load(path, names, globals) {
    const source = (await readFile(new URL(path, import.meta.url), "utf8"))
        .replace(/^import [\s\S]*?;\r?\n/gm, "")
        .replace(/\bexport default /g, "")
        .replace(/\bexport /g, "");
    return vm.runInNewContext(`${source}\n;({ ${names} })`, {
        turns: () => ({}),
        ...globals,
    });
}

function deferred() {
    let resolve;
    const promise = new Promise((done) => (resolve = done));
    return { promise, resolve };
}

async function transfer() {
    class Part {
        constructor(fields) {
            Object.assign(this, fields);
        }
    }
    return load("../../src/utils/transfer.js", "uploadParts", {
        Api: {
            upload: { SaveFilePart: Part, SaveBigFilePart: Part },
            InputFile: Part,
            InputFileBig: Part,
        },
        Buffer,
        errors: {
            RPCError: class extends Error {},
            FloodWaitError: class extends Error {},
        },
        helpers: { generateRandomLong: () => 42 },
        performance,
    });
}

test("upload failure drains started reads and schedules no further chunks", async () => {
    const { uploadParts } = await transfer();
    const gate = deferred();
    const error = new Error("source failed");
    const slices = [];
    const file = {
        name: "a",
        size: 4,
        slice(start) {
            slices.push(start);
            return {
                arrayBuffer: () =>
                    start === 0 ? gate.promise : Promise.reject(error),
            };
        },
    };
    const client = {
        session: { dcId: 1 },
        getSender: async () => ({}),
        invoke: async () => {},
    };
    let settled = false;
    const upload = uploadParts(client, file, { partSize: 1, inflight: 2 });
    upload.then(
        () => (settled = true),
        () => (settled = true),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    assert.deepEqual(slices, [0, 1]);
    gate.resolve(Uint8Array.of(7).buffer);
    await assert.rejects(upload, (actual) => actual === error);
    assert.deepEqual(slices, [0, 1]);
});

test("successful upload preserves parts and bytes", async () => {
    const { uploadParts } = await transfer();
    const sent = [];
    const client = {
        session: { dcId: 1 },
        getSender: async () => ({}),
        invoke: async (part) => sent.push([part.filePart, ...part.bytes]),
    };
    const file = new File([Uint8Array.of(1, 2, 3, 4, 5)], "a");
    const result = await uploadParts(client, file, {
        partSize: 2,
        inflight: 2,
    });
    assert.equal(result.parts, 3);
    assert.equal(result.name, "a");
    assert.deepEqual(
        sent.sort((a, b) => a[0] - b[0]),
        [
            [0, 1, 2],
            [1, 3, 4],
            [2, 5],
        ],
    );
});

test("fingerprint failure drains sampled reads and retains first error", async () => {
    const { uploadFile } = await load(
        "../../src/utils/uploadFile.js",
        "uploadFile",
        {
            CHUNK: 512 * 1024,
            FILE_ENCRYPTION: true,
            sliceLimit: () => Infinity,
        },
    );
    const gate = deferred();
    const error = new Error("sample failed");
    let index = 0;
    const file = {
        size: 10,
        slice() {
            const current = index++;
            return {
                arrayBuffer: () =>
                    current === 0
                        ? gate.promise
                        : current === 1
                        ? Promise.reject(error)
                        : Promise.resolve(new ArrayBuffer(0)),
            };
        },
    };
    let settled = false;
    const upload = uploadFile("id", file, { client: {} });
    upload.then(
        () => (settled = true),
        () => (settled = true),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal(index, 9);
    gate.resolve(new ArrayBuffer(0));
    await assert.rejects(upload, (actual) => actual === error);
});

test("fingerprint success preserves sample order and bytes", async () => {
    const { fingerprint } = await load(
        "../../src/utils/uploadFile.js",
        "fingerprint",
        { CHUNK: 1, crypto: webcrypto },
    );
    const file = new File([Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8)], "a");
    const expected = new Uint8Array([
        0, 0, 0, 0, 0, 0, 0, 8, 1, 2, 3, 4, 5, 6, 7, 8, 1, 2, 3, 4, 5, 6, 7, 8,
        2, 3, 4, 5, 6, 7, 8,
    ]);
    const digest = await webcrypto.subtle.digest("SHA-256", expected);
    assert.equal(await fingerprint(file), Buffer.from(digest).toString("hex"));
});
