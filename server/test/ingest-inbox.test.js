import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";

Object.defineProperty(globalThis, "crypto", {
    value: webcrypto,
    configurable: true,
});
const data = (s) =>
    `data:text/javascript;base64,${Buffer.from(s).toString("base64")}`;
const stateUrl = data(
    'export let state="pending", key=null; export function set(s,k){state=s;key=k} export const getIngestKeyState=()=>state; export const getIngestPrivateKey=()=>key;',
);
const state = await import(stateUrl);
const source = (
    await readFile(
        new URL("../../src/services/ingestInbox.js", import.meta.url),
        "utf8",
    )
)
    .replace('"./api"', JSON.stringify(data("export const api={}")))
    .replace('"./drive"', JSON.stringify(data("export const placeholder=0")))
    .replace('"./ingestKey"', JSON.stringify(stateUrl));
const { importPending, startIngestWatcher } = await import(data(source));
const pair = await crypto.subtle.generateKey(
    {
        name: "RSA-OAEP",
        modulusLength: 3072,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
    },
    false,
    ["encrypt", "decrypt"],
);
const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const encode = (value) => new TextEncoder().encode(value);
let serial = 0;
async function item({
    name = "clip.mp4",
    mime = "video/mp4",
    size = 123,
    keyLength = 32,
    sealedSize = size,
    aad = "cg-ingest-meta-v1",
} = {}) {
    const raw = crypto.getRandomValues(new Uint8Array(keyLength));
    const aesRaw = keyLength === 32 ? raw : new Uint8Array(32);
    const aes = await crypto.subtle.importKey("raw", aesRaw, "AES-GCM", false, [
        "encrypt",
    ]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: encode(aad) },
        aes,
        encode(JSON.stringify({ name, mime })),
    );
    const enc = {
        v: 1,
        key: b64(raw),
        nonce: b64(new Uint8Array([1, 2, 3, 4])),
        chunk: 524288,
        size: sealedSize,
    };
    const sealedKey = await crypto.subtle.encrypt(
        { name: "RSA-OAEP" },
        pair.publicKey,
        encode(JSON.stringify(enc)),
    );
    const id = ++serial;
    return {
        id: String(id),
        messageId: id,
        size,
        createdAt: id,
        sealedKey: b64(sealedKey),
        meta: { iv: b64(iv), ct: b64(ct) },
        expected: enc,
    };
}
function fixture(items) {
    const records = [],
        events = [];
    const tree = {
        getSnapshot: () => ({ records }),
        createFolder(name, parent) {
            const record = {
                id: `folder${records.length}`,
                type: "folder",
                name,
                parent,
            };
            records.push(record);
            events.push("folder");
            return record;
        },
        createFile(props) {
            const record = {
                id: `file${records.length}`,
                type: "file",
                ...props,
            };
            records.push(record);
            events.push("file");
            return record;
        },
        update(id, changes) {
            Object.assign(
                records.find((r) => r.id === id),
                changes,
            );
            events.push("update");
        },
        async flush() {
            events.push("flush");
        },
    };
    const client = {
        async ingestListPending() {
            return items;
        },
        async ingestAck(id) {
            events.push(`ack:${id}`);
        },
    };
    return { records, events, tree, client };
}
const run = (f, privateKey = pair.privateKey) =>
    importPending({ ...f, privateKey });

test("imports oldest first, reuses a live root folder, persists before ack and retries acknowledgement", async () => {
    const a = await item(),
        b = await item();
    const f = fixture([b, a]);
    let fail = true;
    f.client.ingestAck = async (id) => {
        f.events.push(`ack:${id}`);
        if (fail && id === a.id) {
            fail = false;
            throw Error();
        }
    };
    assert.deepEqual(await run(f), {
        imported: 2,
        acked: 1,
        failed: 0,
        skipped: 0,
    });
    assert.deepEqual(f.events, [
        "folder",
        "file",
        "update",
        "flush",
        `ack:${a.id}`,
        "file",
        "update",
        "flush",
        `ack:${b.id}`,
    ]);
    const [folder, file, second] = f.records;
    assert.deepEqual(folder, {
        id: "folder0",
        type: "folder",
        name: "Từ gateway",
        parent: null,
    });
    assert.deepEqual(file, {
        id: "file1",
        type: "file",
        name: "clip.mp4",
        parent: folder.id,
        size: 123,
        mime: "video/mp4",
        createdAt: a.createdAt,
        file_id: a.messageId,
        sentAs: "file",
        enc: a.expected,
    });
    assert.equal(second.parent, folder.id);
    file.file_id = String(file.file_id);
    assert.deepEqual(await run(f), {
        imported: 0,
        acked: 2,
        failed: 0,
        skipped: 0,
    });
    assert.equal(f.records.length, 3);
});

test("invalid envelopes and metadata fail independently, leaving valid items importable", async () => {
    const bad = await item();
    bad.sealedKey = "bad";
    const mismatch = await item({ sealedSize: 124 });
    const wrongKey = await item({ keyLength: 16 });
    const wrongAad = await item({ aad: "wrong" });
    const flipped = await item();
    const bytes = Buffer.from(flipped.meta.ct, "base64");
    bytes[0] ^= 1;
    flipped.meta.ct = b64(bytes);
    const good = await item();
    const f = fixture([bad, mismatch, wrongKey, wrongAad, flipped, good]);
    assert.deepEqual(await run(f), {
        imported: 1,
        acked: 1,
        failed: 5,
        skipped: 0,
    });
    assert.deepEqual(
        f.events.filter((e) => e.startsWith("ack:")),
        [`ack:${good.id}`],
    );
});

test("null key skips; sanitizes names and falls back for invalid lengths", async () => {
    const items = [
        await item({ name: " a/\\\u0001b ", mime: "" }),
        await item({ name: "x".repeat(256), mime: "x".repeat(101) }),
        await item({ name: " \u0000 " }),
    ];
    const f = fixture(items);
    assert.deepEqual(await importPending({ ...f, privateKey: null }), {
        imported: 0,
        acked: 0,
        failed: 0,
        skipped: 3,
    });
    assert.deepEqual(f.events, []);
    assert.equal((await run(f)).imported, 3);
    assert.deepEqual(
        f.records.filter((r) => r.type === "file").map((r) => [r.name, r.mime]),
        [
            ["a__b", "application/octet-stream"],
            ["video", "application/octet-stream"],
            ["video", "video/mp4"],
        ],
    );
});

test("existing live folder is reused and failed flush is retried before acknowledgement", async () => {
    const one = await item();
    const f = fixture([one]);
    f.records.push(
        {
            id: "trash",
            type: "folder",
            name: "Từ gateway",
            parent: null,
            trashedAt: 1,
        },
        { id: "live", type: "folder", name: "Từ gateway", parent: null },
    );
    let fail = true;
    f.tree.flush = async () => {
        f.events.push("flush");
        if (fail) {
            fail = false;
            throw Error();
        }
    };
    assert.deepEqual(await run(f), {
        imported: 0,
        acked: 0,
        failed: 1,
        skipped: 0,
    });
    assert.equal(f.records[2].parent, "live");
    assert.deepEqual(await run(f), {
        imported: 0,
        acked: 1,
        failed: 0,
        skipped: 0,
    });
    assert.deepEqual(f.events.slice(-2), ["flush", `ack:${one.id}`]);
});

test("watcher gates overlapping and locked ticks, survives errors, notifies and stops", async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    try {
        const one = await item();
        const f = fixture([one]);
        let calls = 0,
            release;
        f.client.ingestListPending = () => {
            calls++;
            if (calls === 1)
                return new Promise((resolve) => {
                    release = resolve;
                });
            if (calls === 2) throw Error();
            return Promise.resolve([one]);
        };
        const notifications = [];
        state.set("ready", pair.privateKey);
        const stop = startIngestWatcher({
            intervalMs: 100,
            client: f.client,
            tree: f.tree,
            onImported: (...args) => notifications.push(args),
        });
        assert.equal(calls, 1);
        mock.timers.tick(100);
        assert.equal(calls, 1);
        release([]);
        await new Promise(setImmediate);
        state.set("pending", null);
        mock.timers.tick(100);
        assert.equal(calls, 1);
        state.set("ready", pair.privateKey);
        mock.timers.tick(100);
        await new Promise(setImmediate);
        assert.equal(calls, 2);
        mock.timers.tick(100);
        await new Promise(setImmediate);
        // WebCrypto completion is asynchronous, not controlled by mock timers.
        while (!notifications.length) await new Promise(setImmediate);
        assert.deepEqual(notifications, [[1, ["clip.mp4"]]]);
        stop();
        mock.timers.tick(100);
        assert.equal(calls, 3);
    } finally {
        mock.timers.reset();
        state.set("pending", null);
    }
});
