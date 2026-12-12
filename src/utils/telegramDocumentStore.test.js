import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DocumentStoreError, PART } from "../services/documentStore.js";

const source = (
    await readFile(
        new URL("../services/telegramDocumentStore.js", import.meta.url),
        "utf8",
    )
)
    .replace(
        'import { Api } from "telegram";',
        "const Api = { InputDocumentFileLocation: class { constructor(value) { Object.assign(this, value); } } };",
    )
    .replace(
        'import { pooledFilePart } from "../utils/transfer.js";',
        'const pooledFilePart = () => { throw new Error("unexpected default"); };',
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
    await assert.rejects(f.store.uploadDocument({}), {
        code: "NETWORK",
        message: "not implemented",
    });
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
