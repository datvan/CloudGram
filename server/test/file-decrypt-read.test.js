import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import * as cryptoFile from "../../src/services/fileCrypto.js";

test("encrypted range crosses chunks, reads last chunk, and rejects tampering", async () => {
    const { CHUNK, newFileKey, importFileKey, encryptChunk } = cryptoFile;
    const plain = Uint8Array.from({ length: CHUNK + 31 }, (_, i) => i % 251);
    const enc = { ...newFileKey(), size: plain.length };
    const key = await importFileKey(enc);
    const first = await encryptChunk(
        key,
        enc,
        0,
        plain.subarray(0, CHUNK),
        false,
    );
    const last = await encryptChunk(key, enc, 1, plain.subarray(CHUNK), true);
    const cipher = new Uint8Array(first.length + last.length);
    cipher.set(first);
    cipher.set(last, first.length);
    const source = await readFile(
        new URL("../../src/utils/transfer.js", import.meta.url),
        "utf8",
    );
    const body = source.slice(
        source.indexOf("export async function encryptedRange"),
        source.indexOf("export async function filePart"),
    );
    const read = vm.runInNewContext(
        `(${body.replace(
            "export async function encryptedRange",
            "async function encryptedRange",
        )})`,
        {
            ...cryptoFile,
            decryptFileChunk: cryptoFile.decryptChunk,
            Uint8Array,
            Math,
            MB: 1024 * 1024,
            filePart: async (_client, _file, index, size) =>
                cipher.slice(index * size, (index + 1) * size),
        },
    );
    assert.deepEqual(
        await read(null, { size: cipher.length }, enc, CHUNK - 8, CHUNK + 12),
        plain.slice(CHUNK - 8, CHUNK + 13),
    );
    assert.deepEqual(
        await read(
            null,
            { size: cipher.length },
            enc,
            CHUNK + 20,
            plain.length - 1,
        ),
        plain.slice(CHUNK + 20),
    );
    cipher[CHUNK + 20] ^= 1;
    await assert.rejects(
        read(null, { size: cipher.length }, enc, CHUNK, plain.length - 1),
    );
});

test("empty file has one authenticated chunk", async () => {
    const enc = { ...cryptoFile.newFileKey(), size: 0 };
    const key = await cryptoFile.importFileKey(enc);
    const cipher = await cryptoFile.encryptChunk(
        key,
        enc,
        0,
        new Uint8Array(),
        true,
    );
    assert.equal(cryptoFile.chunkCount(0), 1);
    assert.equal(cryptoFile.encryptedSize(0), 16);
    assert.equal(cipher.length, 16);
    assert.equal(
        (await cryptoFile.decryptChunk(key, enc, 0, cipher, true)).length,
        0,
    );
    const source = await readFile(
        new URL("../../src/utils/transfer.js", import.meta.url),
        "utf8",
    );
    const body = source.slice(
        source.indexOf("export async function encryptedRange"),
        source.indexOf("export async function filePart"),
    );
    const read = vm.runInNewContext(
        `(${body.replace(
            "export async function encryptedRange",
            "async function encryptedRange",
        )})`,
        {
            ...cryptoFile,
            decryptFileChunk: cryptoFile.decryptChunk,
            Uint8Array,
            Math,
            MB: 1024 * 1024,
            filePart: async () => cipher,
        },
    );
    assert.equal((await read(null, { size: 16 }, enc, 0, -1)).length, 0);
    cipher[0] ^= 1;
    await assert.rejects(read(null, { size: 16 }, enc, 0, -1));
});

test("downloadEncrypted reads each 1 MiB block once in parallel and decrypts whole file", async () => {
    const {
        CHUNK,
        newFileKey,
        importFileKey,
        encryptChunk,
        chunkCount,
        encryptedSize,
    } = cryptoFile;
    const plain = Uint8Array.from(
        { length: 2 * 1024 * 1024 + 600 * 1024 },
        (_, i) => (i * 17) % 251,
    );
    const enc = { ...newFileKey(), size: plain.length };
    const key = await importFileKey(enc);
    const totalChunks = chunkCount(plain.length);
    const cipher = new Uint8Array(encryptedSize(plain.length));
    let at = 0;
    for (let i = 0; i < totalChunks; i += 1) {
        const part = plain.subarray(
            i * CHUNK,
            Math.min(plain.length, (i + 1) * CHUNK),
        );
        const c = await encryptChunk(key, enc, i, part, i === totalChunks - 1);
        cipher.set(c, at);
        at += c.length;
    }
    const source = await readFile(
        new URL("../../src/utils/transfer.js", import.meta.url),
        "utf8",
    );
    const body = source.slice(
        source.indexOf("export async function downloadEncrypted"),
        source.indexOf("/** Read and authenticate whole encrypted chunks"),
    );
    const readIndices = [];
    const MB = 1024 * 1024;
    const download = vm.runInNewContext(
        `(${body.replace(
            "export async function downloadEncrypted",
            "async function downloadEncrypted",
        )})`,
        {
            ...cryptoFile,
            decryptFileChunk: cryptoFile.decryptChunk,
            DOWNLOAD_DEFAULTS: { partSize: MB, inflight: 8 },
            Uint8Array,
            Array,
            Promise,
            Math,
            MB,
            pooledFilePart: async (_client, _file, index, size) => {
                readIndices.push(index);
                return cipher.slice(index * size, (index + 1) * size);
            },
        },
    );
    const written = new Uint8Array(plain.length);
    await download(null, { size: cipher.length }, enc, {
        write: (bytes, offset) => written.set(bytes, offset),
    });
    assert.deepEqual(written, plain);
    // 2.6 MiB ciphertext spans 3 x 1 MiB blocks; each block read exactly once
    assert.deepEqual(readIndices, [0, 1, 2]);
});

test("file worker decrypts and falls back inline when unavailable", async () => {
    const source = await readFile(
        new URL("../../src/services/decryptWorkers.js", import.meta.url),
        "utf8",
    );
    const body = source
        .slice(
            source.indexOf("function fileWorkerMain"),
            source.indexOf("// the GramJS"),
        )
        .replace(
            "export async function decryptFileChunk",
            "async function decryptFileChunk",
        );
    let handler;
    let active;
    const self = {
        addEventListener: (_type, fn) => {
            handler = fn;
        },
        postMessage: (data) => active.onmessage({ data }),
    };
    class FakeWorker {
        constructor() {
            active = this;
        }
        postMessage(data) {
            handler({ data });
        }
        terminate() {}
    }
    const context = {
        self,
        crypto,
        atob,
        Uint8Array,
        DataView,
        BigInt,
        TextEncoder,
        Blob,
        URL: { createObjectURL: () => "blob:test", revokeObjectURL() {} },
        Worker: FakeWorker,
        decryptChunk: cryptoFile.decryptChunk,
        setTimeout,
        clearTimeout,
        WORKER_TIMEOUT: 1000,
    };
    const worker = vm.runInNewContext(
        `${body}\nfileWorkerMain(); decryptFileChunk`,
        context,
    );
    const enc = { ...cryptoFile.newFileKey(), size: 3 };
    const key = await cryptoFile.importFileKey(enc);
    const plain = Uint8Array.of(4, 5, 6);
    const cipher = await cryptoFile.encryptChunk(key, enc, 0, plain, true);
    assert.deepEqual(await worker(key, enc, 0, cipher, true), plain);
    cipher[0] ^= 1;
    await assert.rejects(worker(key, enc, 0, cipher, true));
    cipher[0] ^= 1;
    const fallback = vm.runInNewContext(`${body}\ndecryptFileChunk`, {
        ...context,
        Worker: undefined,
    });
    assert.deepEqual(await fallback(key, enc, 0, cipher, true), plain);
});

test("legacy record downloads unchanged", async () => {
    const source = await readFile(
        new URL("../../src/utils/downloadFile.js", import.meta.url),
        "utf8",
    );
    const body = source.slice(
        source.indexOf("export async function fetchFile"),
        source.indexOf("/**\n * A file sent as several"),
    );
    const original = Uint8Array.of(1, 2, 3, 4);
    const file = {
        size: original.length,
        mimeType: "application/octet-stream",
    };
    const client = { getMessages: async () => [{ media: {} }] };
    const fetch = vm.runInNewContext(
        `(${body.replace(
            "export async function fetchFile",
            "async function fetchFile",
        )})`,
        {
            Store: { dispatch() {} },
            getRecord: () => ({ file_id: 7 }),
            messagesOf: () => [7],
            getClient: () => client,
            locate: () => file,
            downloadParts: async () => original,
            downloadProgress: () => ({}),
            completedProgress: () => ({}),
            errorProgress: () => ({}),
            Blob,
            Math,
            TO_DISK: 64 * 1024 * 1024,
            console,
        },
    );
    const result = await fetch("record", 7);
    assert.deepEqual(new Uint8Array(await result.arrayBuffer()), original);
});

test("stream joins split records using each part's own key", async () => {
    const source = await readFile(
        new URL("../../src/services/stream.js", import.meta.url),
        "utf8",
    );
    const body = source.slice(
        source.indexOf("async function fetchPart"),
        source.indexOf("function trim"),
    );
    const pieces = [
        { start: 0, size: 3, enc: { key: "first" } },
        { start: 3, size: 4, enc: { key: "second" } },
    ];
    const seen = [];
    const fetch = vm.runInNewContext(`(${body})`, {
        info: async () => ({ size: 7, pieces }),
        getClient: () => ({}),
        PART: 1024 * 1024,
        Uint8Array,
        Math,
        encryptedRange: async (_client, _piece, enc, start, end) => {
            seen.push(enc.key);
            return new Uint8Array(end - start + 1).fill(
                enc.key === "first" ? 1 : 2,
            );
        },
    });
    assert.deepEqual(await fetch(7, 0), Uint8Array.of(1, 1, 1, 2, 2, 2, 2));
    assert.deepEqual(seen, ["first", "second"]);
});

test("share forwards encrypted files without uploading bytes and falls back to copy for plaintext", async () => {
    const source = await readFile(
        new URL("../../src/services/shares.js", import.meta.url),
        "utf8",
    );
    const shareCrypto = await import("../../src/services/shareCrypto.js");
    const plain = Uint8Array.of(9, 8, 7);
    const enc = { ...cryptoFile.newFileKey(), size: plain.length };
    const cipherLen = cryptoFile.encryptedSize(plain.length);
    const body = source
        .replace(/^import [\s\S]*?;\r?\n/gm, "")
        .replace(/\bexport /g, "");
    const fakeApi = {
        InputDocument: class InputDocument {
            constructor(args) {
                Object.assign(this, args);
            }
        },
        InputMediaDocument: class InputMediaDocument {
            constructor(args) {
                Object.assign(this, args);
            }
        },
        messages: {
            SendMedia: class SendMedia {
                constructor(args) {
                    Object.assign(this, args);
                }
            },
        },
    };
    const fakeBigInt = (hex) => hex;

    // 1. Encrypted file on private client -> internal Telegram forward (0 bytes downloaded/uploaded)
    let sentMedia;
    let forwardPayload;
    const forwardCreate = vm.runInNewContext(`${body}\ncreateShare`, {
        ...shareCrypto,
        encryptedSize: cryptoFile.encryptedSize,
        Api: fakeApi,
        bigInt: fakeBigInt,
        crypto,
        Blob,
        Uint8Array,
        Map,
        Set,
        Math,
        Number,
        String,
        Boolean,
        Promise,
        Error,
        PLAY_DIRECT: "https://up.test:8444",
        UPLOAD_OWNER: true,
        uploadScope: () => ({}),
        checkUploadScope: () => {},
        messagesOf: (r) => [r.file_id],
        locate: (m) => m.file,
        getClient: () => ({
            getMe: async () => ({ id: 9001 }),
            getInputEntity: async (u) => ({ peer: u }),
            getMessages: async () => [
                {
                    id: 1,
                    media: {
                        file: { size: cipherLen, mimeType: "video/mp4" },
                        document: {
                            id: 42,
                            accessHash: 7,
                            fileReference: new Uint8Array(1),
                        },
                    },
                },
            ],
            invoke: async (req) => {
                sentMedia = req;
                return { id: 888 };
            },
            deleteMessages: async () => {},
        }),
        downloadEncrypted: async () => {
            throw new Error("forward share must not download bytes");
        },
        downloadParts: async () => {
            throw new Error("forward share must not download bytes");
        },
        api: {
            initShareForward: async () => ({
                token: "tok123",
                target: { id: "555001", username: "cloudgram_relay" },
            }),
            createShare: async (payload) => {
                forwardPayload = payload;
                return {
                    id: "fshare",
                    mode: "forward",
                    complete: true,
                    createdAt: 1,
                    expiresAt: null,
                };
            },
            completeShare: async () => {
                throw new Error("forward share completes immediately");
            },
        },
        putShareChunk: async () => {
            throw new Error("forward share must not upload chunks");
        },
        getRecord: () => ({ file_id: 1 }),
        update() {},
        flush: async () => {},
    });
    const fShare = await forwardCreate(
        { id: "record", file_id: 1, name: "clip.mp4", enc },
        7,
    );
    assert.equal(fShare.mode, "forward");
    assert.equal(sentMedia.message, "cg-share:tok123:0");
    assert.equal(forwardPayload.mode, "forward");
    assert.equal(forwardPayload.token, "tok123");
    assert.deepEqual(structuredClone(forwardPayload.expectedSizes), [
        cipherLen,
    ]);
    const fKey = await shareCrypto.importShareKey(fShare.secret);
    const decoded = await shareCrypto.decryptMeta(fKey, forwardPayload.meta);
    assert.equal(decoded.name, "clip.mp4");
    assert.deepEqual(decoded.parts[0].enc, enc);

    // 2. Unencrypted file -> NEVER calls initShareForward; uses copy mode with direct upload key
    let uploaded;
    let usedDirect;
    let initCalled = false;
    const copyCreate = vm.runInNewContext(`${body}\ncreateShare`, {
        ...shareCrypto,
        encryptedSize: cryptoFile.encryptedSize,
        Api: fakeApi,
        bigInt: fakeBigInt,
        crypto,
        Blob,
        Uint8Array,
        Map,
        Set,
        Math,
        Number,
        String,
        Boolean,
        Promise,
        Error,
        PLAY_DIRECT: "https://up.test:8444",
        UPLOAD_OWNER: true,
        uploadScope: () => ({}),
        checkUploadScope: () => {},
        messagesOf: (r) => [r.file_id],
        locate: (m) => m.file,
        getClient: () => ({
            getMe: async () => ({ id: 9001 }),
            invoke: async () => {
                throw new Error("must not forward plaintext");
            },
            getMessages: async () => [
                {
                    id: 1,
                    media: {
                        file: { size: plain.length, mimeType: "video/mp4" },
                        document: {
                            id: 42,
                            accessHash: 7,
                            fileReference: new Uint8Array(1),
                        },
                    },
                },
            ],
        }),
        downloadEncrypted: async () => {
            throw new Error("unexpected encrypted download");
        },
        downloadParts: async (_c, _f, { write, onProgress }) => {
            await write(plain, 0);
            onProgress?.(plain.length);
        },
        api: {
            initShareForward: async () => {
                initCalled = true;
                throw new Error("must not init forward for plaintext");
            },
            createShare: async () => ({
                id: "share",
                mode: "copy",
                chunkSize: 32,
                chunks: 1,
                uploadKey: "ukey",
            }),
            completeShare: async () => ({}),
        },
        putShareChunk: async (_id, _index, bytes, direct) => {
            uploaded = bytes;
            usedDirect = direct;
        },
        getRecord: () => ({ file_id: 1 }),
        update() {},
        flush: async () => {},
    });
    const share = await copyCreate(
        { id: "record", file_id: 1, name: "plain.mp4" },
        null,
    );
    assert.equal(initCalled, false);
    assert.equal(share.mode, "copy");
    assert.equal(usedDirect.url, "https://up.test:8444");
    assert.equal(usedDirect.key, "ukey");
    const key = await shareCrypto.importShareKey(share.secret);
    assert.deepEqual(await shareCrypto.decryptChunk(key, 0, uploaded), plain);
});
