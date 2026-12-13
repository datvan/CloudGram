import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import process from "node:process";
import { setImmediate } from "node:timers/promises";
import { createMemoryDocumentStore } from "./testing/memoryDocumentStore.js";
import { createMemorySink } from "./testing/memorySink.js";
import { createParityCoder } from "../services/parityWorker.js";
import { DocumentStoreError, PART } from "../services/documentStore.js";
import { encodeIndex, decodeIndex } from "../services/recoveryIndex.js";
import { scanShards } from "../services/scanShards.js";

const source = await readFile(
    new URL("../services/protectPass.js", import.meta.url),
    "utf8",
);
const code = source
    .replace(
        'import { PARITY, SLICE_INTEGRITY } from "../config/features.js";',
        "const PARITY = true, SLICE_INTEGRITY = true;",
    )
    .replaceAll(
        /from "(\.\.\/utils\/[^"]+|\.\/[^"]+)"/g,
        (_, path) =>
            `from "${new URL(path, new URL("../services/protectPass.js", import.meta.url)).href}"`,
    );
const { runProtectPass } = await import(
    `data:text/javascript,${encodeURIComponent(code)}`
);
const uuid = "12345678-1234-4123-8123-123456789abc";
async function fixture(m = 1, columns = 11) {
    const store = createMemoryDocumentStore();
    const parts = [
        columns * PART - 13,
        (columns - 1) * PART + 7,
        (columns - 2) * PART + 5,
    ].map((size, i) => {
        const bytes = new Uint8Array(size).fill(i + 3);
        return { id: store.seed(bytes), size };
    });
    const sink = createMemorySink();
    const result = await runProtectPass({
        record: { parts },
        store,
        coder: createParityCoder({ inline: true }),
        openSink: sink.open,
        m,
        uuid,
        estimateFreeBytes: async () => Infinity,
    });
    for (let i = 0; i < parts.length; i++)
        Object.assign(parts[i], {
            partsHash: result.shards[i].partsHash,
            alg: result.shards[i].alg,
        });
    const parity = [];
    for (const file of result.parityFiles)
        parity.push(
            await store.uploadDocument({
                name: "parity",
                mime: "application/octet-stream",
                caption: "",
                size: file.size,
                readPart: file.readPart,
            }),
        );
    const record = {
        parts,
        parity: {
            v: 1,
            alg: "rs256-cauchy",
            k: 3,
            m,
            partSize: PART,
            shardSize: result.shardSize,
            uuid,
            parts: parity,
            indexId: 999,
        },
    };
    const input = {
        uuid,
        k: 3,
        m,
        shardSize: result.shardSize,
        shards: result.shards.map((s, i) => ({
            ...s,
            id: i < 3 ? parts[i].id : parity[i - 3].id,
        })),
    };
    const key = await crypto.subtle.generateKey(
        { name: "AES-GCM", length: 256 },
        true,
        ["encrypt", "decrypt"],
    );
    const index = await decodeIndex(await encodeIndex(input, key), key);
    store.calls.length = 0;
    return { store, record, index };
}
const scan = (f, extra = {}) => scanShards({ ...f, ...extra });

test("missing index leaves intact shard verdict unchanged", async () => {
    const f = await fixture(1, 3);
    assert.equal((await scan(f)).indexMissing, false);
    const result = await scan(f, { index: null });
    assert.equal(result.verdict.ok, true);
    assert.equal(result.indexMissing, true);
});

for (const m of [1, 2])
    test(`healthy unequal shards, ${m} parity, 40+ columns`, async () => {
        const f = await fixture(m, 41);
        const progress = [];
        const result = await scan(f, { onProgress: (v) => progress.push(v) });
        assert.equal(result.verdict.ok, true);
        assert.equal(result.usedIndex, true);
        assert.equal(progress.length, 41);
        assert.equal(progress.at(-1), 1);
        assert.ok(
            f.store.calls.every((call) =>
                ["getDocuments", "readPart"].includes(call.op),
            ),
        );
    });

test("missing, scattered and overlapping data damage", async () => {
    for (const m of [1, 2]) {
        const f = await fixture(m);
        const [a, b] = f.record.parts;
        f.store.flipByte(a.id, 5 * PART);
        f.store.flipByte(b.id, 9 * PART);
        let result = await scan(f);
        assert.deepEqual(
            result.shards.slice(0, 2).map((s) => s.badParts),
            [[5], [9]],
        );
        assert.equal(result.verdict.recoverable, true);
        f.store.flipByte(b.id, 5 * PART);
        result = await scan(f);
        assert.equal(result.verdict.recoverable, m === 2);
        assert.deepEqual(result.verdict.unrecoverableParts, m === 1 ? [5] : []);
        f.store.remove(a.id);
        result = await scan(f);
        assert.equal(result.shards[0].reason, "missing");
        assert.equal(result.shards[0].whole, true);
    }
    const f = await fixture();
    f.store.remove(f.record.parts[0].id);
    assert.equal((await scan(f)).verdict.recoverable, true);
});

test("truncation, parity corruption, fallback and unknown", async () => {
    const f = await fixture();
    f.store.truncate(f.record.parts[0].id, 5 * PART + 10);
    f.store.flipByte(f.record.parity.parts[0].id, 2 * PART);
    let result = await scan(f);
    assert.equal(result.shards[0].reason, "size");
    assert.deepEqual(result.shards[0].badParts, [5, 6, 7, 8, 9, 10]);
    assert.deepEqual(result.shards[3].badParts, [2]);
    result = await scan(f, { index: null });
    assert.equal(result.usedIndex, false);
    assert.equal(result.shards[0].whole, true);
    assert.equal(result.shards[3].reason, "hash");
    assert.equal(result.shards[3].whole, true);
    const old = await fixture();
    delete old.record.parts[0].partsHash;
    result = await scan(old, { index: null });
    assert.equal(result.shards[0].status, "unknown");
    assert.equal(result.verdict.unknown, true);
    assert.equal(result.verdict.ok, false);
    assert.equal(result.verdict.recoverable, false);
    assert.equal(result.verdict.badShardCount, 0);
});

test("untrusted or mismatched table falls back to shard hash", async () => {
    const f = await fixture();
    f.index.shards[0].partHashes[0][0] ^= 1;
    f.store.flipByte(f.record.parts[0].id, 5 * PART);
    const result = await scan(f);
    assert.equal(result.shards[0].whole, true);
    assert.equal(result.shards[0].reason, "hash");
    assert.equal(result.usedIndex, true);
});

test("read errors, abort, read ahead and drained failures", async () => {
    const f = await fixture();
    let reference;
    for (const readAhead of [1, 6, 16]) {
        const result = await scan(f, { readAhead });
        if (reference) assert.deepEqual(result, reference);
        reference = result;
    }
    for (const code of ["FLOOD", "NETWORK"]) {
        f.store.failNext("readPart", new DocumentStoreError(code));
        await assert.rejects(scan(f), { code });
    }
    const controller = new AbortController();
    await assert.rejects(
        scan(f, {
            signal: controller.signal,
            onProgress: () => controller.abort(),
        }),
        { name: "AbortError" },
    );
    const read = f.store.readPart;
    let outstanding = 0;
    f.store.readPart = async (id, part, options) => {
        outstanding++;
        try {
            await setImmediate();
            if (part === 2 || part === 3)
                throw new DocumentStoreError("NETWORK", `column ${part}`);
            return await read(id, part, options);
        } finally {
            outstanding--;
        }
    };
    const unhandled = [];
    const listener = (error) => unhandled.push(error);
    process.on("unhandledRejection", listener);
    try {
        await assert.rejects(scan(f), { message: "column 2" });
        await setImmediate();
        assert.equal(outstanding, 0);
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", listener);
    }
});

test("changed id needs record hash to trust index table", async () => {
    const f = await fixture();
    f.index.shards[0].id += 10000;
    delete f.record.parts[0].partsHash;
    assert.equal((await scan(f)).shards[0].status, "unknown");
    f.record.parts[0].partsHash = f.index.shards[0].partsHash;
    assert.equal((await scan(f)).shards[0].status, "ok");
});
