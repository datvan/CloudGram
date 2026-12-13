import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DocumentStoreError, PART } from "../services/documentStore.js";
import { webcrypto } from "node:crypto";
globalThis.crypto ??= webcrypto;

const source = (
    await readFile(
        new URL("../services/telegramDocumentStore.js", import.meta.url),
        "utf8",
    )
)
    .replace(
        'import { Api } from "telegram";',
        "const Attribute = class { constructor(value) { Object.assign(this, value); } }; const Api = { InputDocumentFileLocation: Attribute, DocumentAttributeFilename: Attribute };",
    )
    .replace(
        'import { pooledFilePart, uploadParts, turns } from "../utils/transfer.js";',
        'const pooledFilePart = () => { throw new Error("unexpected default"); }; const uploadParts = pooledFilePart; const turns = () => ({ take: async () => {}, give: () => {} });',
    )
    .replace(
        '"../utils/sliceIntegrity.js"',
        `"${new URL("./sliceIntegrity.js", import.meta.url).href}"`,
    )
    .replace(
        '"./documentStore.js"',
        `"${new URL("../services/documentStore.js", import.meta.url).href}"`,
    );
const { createTelegramDocumentStore } = await import(
    `data:text/javascript,${encodeURIComponent(source)}`
);

function fixture() {
    const messages = new Map();
    const calls = [];
    const client = {
        async getMessages(peer, { ids }) {
            calls.push(["get", peer, [...ids]]);
            return ids.map((id) => messages.get(id)?.message ?? null).reverse();
        },
        async deleteMessages(...args) {
            calls.push(["delete", ...args]);
            for (const id of args[1]) messages.delete(id);
        },
    };
    function seed(id, bytes, name = "n", caption = "c") {
        messages.set(id, {
            bytes,
            message: {
                id,
                message: caption,
                media: {
                    document: {
                        id,
                        accessHash: id + 1,
                        fileReference: new Uint8Array([1]),
                        dcId: 2,
                        size: { value: bytes.length },
                        attributes: [{ fileName: name }],
                    },
                },
            },
        });
    }
    const deps = {
        async pooledFilePart(_client, target, index, size) {
            calls.push(["part", target, index, size]);
            return messages
                .get(target.location.id)
                .bytes.slice(index * size, (index + 1) * size);
        },
    };
    return {
        messages,
        calls,
        client,
        deps,
        seed,
        store: createTelegramDocumentStore({ client, deps }),
    };
}

test("read-side conformance for seeded documents", async () => {
    const f = fixture();
    for (const [id, size] of [0, 17, PART, PART * 2, PART * 3 + 19].entries()) {
        const bytes = Uint8Array.from({ length: size }, (_, i) => i % 251);
        f.seed(id + 1, bytes);
        assert.deepEqual(await f.store.getDocuments([id + 1]), [
            { id: id + 1, size, name: "n", caption: "c" },
        ]);
        if (!size)
            assert.deepEqual(
                await f.store.readPart(id + 1, 0),
                new Uint8Array(),
            );
        for (let i = 0; i * PART < size; i++)
            assert.deepEqual(
                await f.store.readPart(id + 1, i),
                bytes.slice(i * PART, (i + 1) * PART),
            );
        await assert.rejects(
            f.store.readPart(id + 1, Math.max(1, Math.ceil(size / PART))),
            { code: "RANGE" },
        );
        await f.store.deleteMessages([id + 1]);
        assert.deepEqual(await f.store.getDocuments([id + 1]), [null]);
        await assert.rejects(f.store.readPart(id + 1, 0), { code: "MISSING" });
    }
});

test("batching preserves order, nulls, names and captions", async () => {
    const f = fixture();
    for (let i = 1; i <= 250; i++)
        if (i !== 42)
            f.seed(i, new Uint8Array([i % 256]), `name${i}`, `caption${i}`);
    f.messages.get(43).message.media = {};
    const docs = await f.store.getDocuments(
        Array.from({ length: 250 }, (_, i) => i + 1),
    );
    assert.deepEqual(
        f.calls.map((call) => call[2].length),
        [100, 100, 50],
    );
    assert.deepEqual(
        docs.map((doc) => doc?.id ?? null),
        Array.from({ length: 250 }, (_, i) =>
            [42, 43].includes(i + 1) ? null : i + 1,
        ),
    );
    assert.deepEqual(docs[0], {
        id: 1,
        size: 1,
        name: "name1",
        caption: "caption1",
    });
});

test("LRU evicts least recently used and retains migrated target", async () => {
    const f = fixture();
    for (let id = 1; id <= 17; id++) f.seed(id, new Uint8Array([id]));
    for (let id = 1; id <= 16; id++) await f.store.readPart(id, 0);
    const first = f.calls.find((call) => call[0] === "part")[1];
    first.dcId = 9;
    await f.store.readPart(1, 0);
    assert.equal(f.calls.at(-1)[1], first);
    assert.equal(f.calls.at(-1)[1].dcId, 9);
    assert.equal(first.location.thumbSize, "");
    await f.store.readPart(17, 0);
    await f.store.readPart(2, 0);
    assert.equal(
        f.calls.filter((call) => call[0] === "get" && call[2][0] === 2).length,
        2,
    );
});

test("errors, cancellation and short reads", async () => {
    const f = fixture();
    f.seed(1, new Uint8Array([1, 2]));
    await assert.rejects(f.store.readPart(99, 0), { code: "MISSING" });
    await assert.rejects(f.store.readPart(1, -1), { code: "RANGE" });
    await assert.rejects(f.store.readPart(1, 1), { code: "RANGE" });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        f.store.readPart(1, 0, { signal: controller.signal }),
        { code: "ABORTED" },
    );
    const after = new AbortController();
    f.deps.pooledFilePart = async () => {
        after.abort();
        return new Uint8Array(2);
    };
    let store = createTelegramDocumentStore(f);
    await assert.rejects(store.readPart(1, 0, { signal: after.signal }), {
        code: "ABORTED",
    });
    f.deps.pooledFilePart = async () => new Uint8Array(1);
    store = createTelegramDocumentStore(f);
    await assert.rejects(store.readPart(1, 0), { code: "NETWORK" });
    const flood = Object.assign(new Error("wait"), { seconds: 7 });
    f.deps.pooledFilePart = async () => {
        throw flood;
    };
    store = createTelegramDocumentStore(f);
    await assert.rejects(
        store.readPart(1, 0),
        (error) =>
            error instanceof DocumentStoreError &&
            error.code === "FLOOD" &&
            error.seconds === 7 &&
            error.cause === flood,
    );
    const failure = new Error("network");
    f.deps.pooledFilePart = async () => {
        throw failure;
    };
    store = createTelegramDocumentStore(f);
    await assert.rejects(
        store.readPart(1, 0),
        (error) => error.code === "NETWORK" && error.cause === failure,
    );
});

test("delete uses revoke and skips empty lists", async () => {
    const f = fixture();
    await f.store.deleteMessages([]);
    assert.deepEqual(f.calls, []);
    await f.store.deleteMessages([3, 4]);
    assert.deepEqual(f.calls, [["delete", "me", [3, 4], { revoke: true }]]);
});

test("upload conformance, metadata, progress and part alignment", async () => {
    const f = fixture();
    const bytes = Uint8Array.from({ length: PART * 2 + 19 }, (_, i) => i % 251);
    let sent;
    const progress = () => {};
    f.deps.uploadParts = async (_client, file, options) => {
        assert.equal(options.onProgress, progress);
        assert.throws(() => file.slice(1, 2), { code: "RANGE" });
        assert.throws(() => file.slice(0, file.size + 1), { code: "RANGE" });
        const chunks = [];
        for (let i = 0; i < bytes.length; i += PART)
            chunks.push(
                new Uint8Array(
                    await file
                        .slice(i, Math.min(i + PART, file.size))
                        .arrayBuffer(),
                ),
            );
        assert.deepEqual(
            chunks.flatMap((chunk) => [...chunk]),
            [...bytes],
        );
        return { name: file.name };
    };
    f.deps.sendFile = async (_client, options) => {
        sent = options;
        f.seed(42, bytes, options.attributes[0].fileName, options.caption);
        return f.messages.get(42).message;
    };
    const store = createTelegramDocumentStore(f);
    const result = await store.uploadDocument({
        name: "recovery.bin",
        caption: "marker",
        mime: "application/test",
        size: bytes.length,
        readPart: async (i) => bytes.slice(i * PART, (i + 1) * PART),
        onProgress: progress,
    });
    assert.equal(result.id, 42);
    assert.equal(result.size, bytes.length);
    assert.equal(result.alg, "sha256-parts-512k");
    assert.match(result.partsHash, /^[0-9a-f]{64}$/);
    assert.equal(sent.forceDocument, true);
    assert.equal(sent.mimeType, "application/test");
    assert.equal(sent.caption, "marker");
    assert.equal(sent.attributes[0].fileName, "recovery.bin");
    assert.equal("thumb" in sent, false);
    assert.deepEqual(await store.getDocuments([42]), [
        { id: 42, size: bytes.length, name: "recovery.bin", caption: "marker" },
    ]);
    for (let i = 0; i * PART < bytes.length; i++)
        assert.deepEqual(
            await store.readPart(42, i),
            bytes.slice(i * PART, (i + 1) * PART),
        );
});

test("proxy batches parts and retries overwrite hashes", async () => {
    const f = fixture();
    const bytes = Uint8Array.from({ length: PART * 8 }, (_, i) => i % 251);
    const counts = Array(10).fill(0);
    const { hashPart, combineParts } = await import("./sliceIntegrity.js");
    f.deps.hashPart = async (part) => {
        counts[part[0]]++;
        return hashPart(part);
    };
    f.deps.uploadParts = async (_client, file) => {
        const batch = new Uint8Array(
            await file.slice(0, bytes.length).arrayBuffer(),
        );
        assert.deepEqual(batch, bytes);
        assert.deepEqual(counts, [...Array(8).fill(1), 0, 0]);
        await file.slice(0, PART).arrayBuffer();
        return {};
    };
    f.deps.sendFile = async (_client, options) => {
        assert.equal(options.mimeType, "application/octet-stream");
        return { id: 1, media: { document: { size: bytes.length } } };
    };
    const source = Array.from({ length: 8 }, (_, i) =>
        new Uint8Array(PART).fill(i),
    );
    bytes.set(source[0], 0);
    for (let i = 1; i < 8; i++) bytes.set(source[i], i * PART);
    const replacement = new Uint8Array(PART).fill(9);
    let first = true;
    const store = createTelegramDocumentStore(f);
    const result = await store.uploadDocument({
        name: "p",
        size: bytes.length,
        readPart: async (i) => {
            if (i === 0 && !first) return replacement;
            if (i === 0) first = false;
            return source[i];
        },
    });
    assert.deepEqual(counts.slice(0, 8), Array(8).fill(1));
    assert.equal(counts[9], 1);
    source[0] = replacement;
    assert.equal(
        result.partsHash,
        await combineParts(await Promise.all(source.map(hashPart))),
    );
});

test("upload rejects empty, short, missing and mismatched parts before send", async () => {
    const f = fixture();
    let sends = 0,
        uploads = 0;
    f.deps.sendFile = async () => {
        sends++;
    };
    f.deps.uploadParts = async () => {
        uploads++;
        return {};
    };
    let store = createTelegramDocumentStore(f);
    await assert.rejects(store.uploadDocument({ size: 0 }), {
        code: "RANGE",
        message: "empty documents are not supported",
    });
    assert.equal(uploads, 0);
    await assert.rejects(store.uploadDocument({ size: 1 }), {
        code: "NETWORK",
    });
    f.deps.uploadParts = async (_c, file) => {
        await file.slice(0, 2).arrayBuffer();
        return {};
    };
    store = createTelegramDocumentStore(f);
    await assert.rejects(
        store.uploadDocument({
            size: 2,
            readPart: async () => new Uint8Array(1),
        }),
        { code: "NETWORK" },
    );
    f.deps.uploadParts = async (_c, file) => {
        await file.slice(0, 1).arrayBuffer();
        return { partsHash: "wrong" };
    };
    store = createTelegramDocumentStore(f);
    await assert.rejects(
        store.uploadDocument({
            size: 1,
            readPart: async () => new Uint8Array(1),
        }),
        { code: "NETWORK", message: "hash mismatch between upload and source" },
    );
    assert.equal(sends, 0);
});

test("upload maps flood, abort and uncertain sends", async () => {
    const f = fixture();
    const args = { size: 1, readPart: async () => new Uint8Array(1) };
    f.deps.uploadParts = async () => {
        throw Object.assign(new Error("flood"), { seconds: 9 });
    };
    let store = createTelegramDocumentStore(f);
    await assert.rejects(store.uploadDocument(args), {
        code: "FLOOD",
        seconds: 9,
    });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        store.uploadDocument({ ...args, signal: controller.signal }),
        { code: "ABORTED" },
    );
    f.deps.uploadParts = async (_c, file) => {
        await file.slice(0, 1).arrayBuffer();
        return {};
    };
    f.deps.sendFile = async () => {
        throw new Error("lost response");
    };
    store = createTelegramDocumentStore(f);
    await assert.rejects(store.uploadDocument(args), {
        code: "NETWORK",
        maybeSent: true,
    });
});

test("expired file references refresh once", async () => {
    const f = fixture();
    f.seed(1, new Uint8Array([7]));
    let calls = 0;
    f.deps.pooledFilePart = async () => {
        if (++calls === 1) throw { errorMessage: "FILE_REFERENCE_EXPIRED" };
        return new Uint8Array([7]);
    };
    let store = createTelegramDocumentStore(f);
    assert.deepEqual(await store.readPart(1, 0), new Uint8Array([7]));
    assert.equal(f.calls.filter((c) => c[0] === "get").length, 2);
    f.deps.pooledFilePart = async () => {
        throw new Error("FILE_REFERENCE_EXPIRED");
    };
    store = createTelegramDocumentStore(f);
    await assert.rejects(store.readPart(1, 0), { code: "NETWORK" });
    assert.equal(f.calls.filter((c) => c[0] === "get").length, 4);
});
