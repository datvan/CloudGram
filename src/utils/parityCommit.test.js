import test from "node:test";
import assert from "node:assert/strict";
import { createParityCommit } from "../services/parityCommit.js";
import { createProtectJournal } from "../services/protectJournal.js";

const parity = () => ({
    v: 1,
    alg: "rs256-cauchy",
    k: 2,
    m: 1,
    partSize: 524288,
    shardSize: 10,
    uuid: "12345678-1234-4123-8123-123456789abc",
    parts: [{ id: 30, size: 10 }],
    indexId: 40,
});
const file = (id, extra = {}) => ({
    id,
    type: "file",
    modifiedAt: 5,
    updatedAt: 10,
    sha256: "hash",
    parts: [
        { id: 1, size: 10, enc: "key", partsHash: "digest" },
        { id: 2, size: 8 },
    ],
    ...extra,
});
const startedParts = [
    { id: 1, size: 10 },
    { id: 2, size: 8 },
];
function tree(records, failId) {
    const calls = [];
    const api = createParityCommit({
        getSnapshot: () => ({ records }),
        getRecord: (id) => records.find((r) => r.id === id && !r.deleted),
        update: (id, fields, options) => {
            calls.push({ id, options });
            if (id === failId) throw new Error("failed");
            const index = records.findIndex((r) => r.id === id);
            records[index] = {
                ...records[index],
                ...structuredClone(fields),
                updatedAt: records[index].updatedAt + 1,
            };
            if (!options.preserveModifiedAt) records[index].modifiedAt++;
            if (fields.parts && !options.preserveContentHash)
                delete records[index].sha256;
            return records[index];
        },
    });
    return { ...api, records, calls };
}
const errorCode = (code) => (error) => error.code === code;

test("slice zero moves file_id with each matching linked record", () => {
    const t = tree([file("a", { file_id: 1, parity: parity() }), file("b", { file_id: 1 }), file("c", { file_id: 99 })]);
    const swaps = t.addressSwaps([{ kind: "data", ordinal: 0, oldId: 1, newId: 11, size: 10, enc: "key", partsHash: "digest" }], "a");
    t.commitSwaps({ recordId: "a", startedParts, swaps });
    assert.deepEqual(t.records.map((r) => r.file_id), [11, 11, 99]);
    t.records[1].file_id = 1;
    const job = { fileId: "a", startedParts, swaps };
    assert.deepEqual(t.reconcile({ job, snapshot: { records: t.records } }), { state: "reapply", recordIds: ["b"] });
    t.reapply({ job, recordIds: ["b"] });
    assert.equal(t.records[1].file_id, 11);
    assert.equal(t.reconcile({ job, snapshot: { records: t.records } }).state, "confirmed");
});

test("legacy journal repairs a stale file_id after slice zero was written", () => {
    const t = tree([file("a", { file_id: 1, parity: parity() })]);
    t.records[0].parts[0].id = 11;
    const job = { fileId: "a", startedParts, swaps: [{ kind: "data", ordinal: 0, oldId: 1, newId: 11, fileIds: ["a"] }] };
    const outcome = t.reconcile({ job, snapshot: { records: t.records } });
    assert.deepEqual(outcome, { state: "reapply", recordIds: ["a"] });
    t.reapply({ job, recordIds: outcome.recordIds });
    assert.equal(t.records[0].file_id, 11);
    assert.equal(t.reconcile({ job, snapshot: { records: t.records } }).state, "confirmed");
});

test("other slices and single part records do not move file_id", () => {
    const t = tree([file("a", { file_id: 2, parity: parity() })]);
    t.commitSwaps({ recordId: "a", startedParts, swaps: [{ kind: "data", ordinal: 1, oldId: 2, newId: 12 }] });
    assert.equal(t.records[0].file_id, 2);
    const single = file("single", { file_id: 1, parts: [{ id: 1, size: 10 }], parity: parity() });
    const u = tree([single]);
    u.commitSwaps({ recordId: "single", startedParts: [{ id: 1, size: 10 }], swaps: [{ kind: "data", ordinal: 0, oldId: 1, newId: 11 }] });
    assert.equal(u.records[0].file_id, 1);
});

test("partial linked write is completed by journal reconciliation", () => {
    const records = [file("a", { file_id: 1, parity: parity() }), file("b", { file_id: 1, parity: parity() })];
    const t = tree(records, "b");
    const swaps = t.addressSwaps([{ kind: "data", ordinal: 0, oldId: 1, newId: 11, size: 10, enc: "key", partsHash: "digest" }], "a");
    assert.throws(() => t.commitSwaps({ recordId: "a", startedParts, swaps }), errorCode("PARTIAL"));
    assert.deepEqual(records.map((r) => [r.file_id, r.parts[0].id]), [[11, 11], [1, 1]]);
    const resumed = tree(records);
    const job = { fileId: "a", startedParts, swaps };
    const outcome = resumed.reconcile({ job, snapshot: { records } });
    assert.deepEqual(outcome, { state: "reapply", recordIds: ["b"] });
    resumed.reapply({ job, recordIds: outcome.recordIds });
    assert.deepEqual(records.map((r) => [r.file_id, r.parts[0].id]), [[11, 11], [11, 11]]);
    assert.equal(resumed.reconcile({ job, snapshot: { records } }).state, "confirmed");
});

test("protecting one link preserves another link's existing parity", () => {
    const existing = {
        ...parity(),
        uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        retired: [99],
    };
    const t = tree([file("b")]);
    t.commitParity({ recordId: "b", startedParts, parity: existing });
    const before = structuredClone(t.records[0]);
    t.records.unshift(file("a"));
    t.commitParity({ recordId: "a", startedParts, parity: parity() });
    assert.deepEqual(t.records[1], before);
});

test("commit parity to plain and linked files, including trash but excluding deleted", () => {
    for (const records of [
        [file("a")],
        [file("a"), file("b", { trashedAt: 1 }), file("c", { deleted: true })],
    ]) {
        const t = tree(records);
        const ids = t.commitParity({
            recordId: "a",
            startedParts,
            parity: parity(),
        });
        assert.deepEqual(ids, records.length === 1 ? ["a"] : ["a", "b"]);
        for (const id of ids)
            assert.equal(t.records.find((r) => r.id === id).parity.indexId, 40);
        assert.ok(
            t.calls.every(
                (c) =>
                    c.options.preserveModifiedAt &&
                    c.options.preserveContentHash,
            ),
        );
    }
});
test("commit parity rejects changed, existing and invalid metadata", () => {
    assert.throws(
        () =>
            tree([file("a")]).commitParity({
                recordId: "a",
                startedParts: [{ id: 9, size: 10 }],
                parity: parity(),
            }),
        errorCode("CHANGED"),
    );
    assert.throws(
        () =>
            tree([file("a", { parity: parity() })]).commitParity({
                recordId: "a",
                startedParts,
                parity: parity(),
            }),
        errorCode("ALREADY"),
    );
    assert.throws(
        () =>
            tree([file("a")]).commitParity({
                recordId: "a",
                startedParts,
                parity: {},
            }),
        errorCode("SHAPE"),
    );
});
test("partial write reports completed ids", () => {
    const t = tree([file("a"), file("b")], "b");
    assert.throws(
        () => t.commitParity({ recordId: "a", startedParts, parity: parity() }),
        (e) =>
            e.code === "PARTIAL" &&
            assert.deepEqual(e.written, ["a"]) === undefined &&
            assert.deepEqual(e.intended, ["a", "b"]) === undefined,
    );
    assert.equal(t.records[0].parity.indexId, 40);
    assert.equal(t.records[1].parity, undefined);
});
test("data swaps preserve metadata across links and deduplicate retired ids", () => {
    const p = { ...parity(), retired: [1] };
    const t = tree([
        file("a", { parity: p }),
        file("b", { parity: p, trashedAt: 1 }),
        file("c", { deleted: true }),
    ]);
    assert.deepEqual(
        t.commitSwaps({
            recordId: "a",
            startedParts,
            swaps: [{ kind: "data", ordinal: 0, oldId: 1, newId: 11, size: 10, enc: "key", partsHash: "digest" }],
        }),
        ["a", "b"],
    );
    for (const r of t.records.slice(0, 2)) {
        assert.deepEqual(r.parts[0], {
            id: 11,
            size: 10,
            enc: "key",
            partsHash: "digest",
        });
        assert.deepEqual(r.parity.retired, [1]);
        assert.equal(r.sha256, "hash");
        assert.equal(r.modifiedAt, 5);
    }
    assert.ok(
        t.calls.every(
            (c) =>
                c.options.preserveModifiedAt && c.options.preserveContentHash,
        ),
    );
});
test("data swaps update partially shared slices", () => {
    const b = file("b", {
        parts: [
            { id: 1, size: 10, enc: "other" },
            { id: 9, size: 8 },
        ],
    });
    const t = tree([file("a", { parity: parity() }), b]);
    t.commitSwaps({
        recordId: "a",
        startedParts,
        swaps: [{ kind: "data", ordinal: 0, oldId: 1, newId: 11 }],
    });
    assert.deepEqual(t.records[1].parts[0], { id: 1, size: 10, enc: "other" });
});
test("parity swap and wrong old id", () => {
    const t = tree([
        file("a", { parity: parity() }),
        file("b", { parity: parity() }),
    ]);
    assert.throws(
        () =>
            t.commitSwaps({
                recordId: "a",
                startedParts,
                swaps: [{ kind: "parity", ordinal: 0, oldId: 99, newId: 31 }],
            }),
        errorCode("CHANGED"),
    );
    assert.equal(t.calls.length, 0);
    t.commitSwaps({
        recordId: "a",
        startedParts,
        swaps: [{ kind: "parity", ordinal: 0, oldId: 30, newId: 31 }],
    });
    assert.equal(t.records[1].parity.parts[0].id, 31);
    assert.deepEqual(t.records[1].parity.retired, [30]);
});
test("index swap updates hash and retires old id across links", () => {
    const t = tree([
        file("a", { parity: parity() }),
        file("b", { parity: parity() }),
    ]);
    t.commitSwaps({
        recordId: "a",
        startedParts,
        swaps: [{ kind: "index", oldId: 40, newId: 41, newHash: "new" }],
    });
    for (const r of t.records) {
        assert.equal(r.parity.indexId, 41);
        assert.equal(r.parity.indexHash, "new");
        assert.deepEqual(r.parity.retired, [40]);
    }
});
test("reconcile confirms, reapplies stale record, and refuses changed parts", () => {
    const swaps = [{ fileIds: ["a", "b"], oldId: 1, newId: 11 }];
    const a = file("a", {
        parts: [
            { id: 11, size: 10 },
            { id: 2, size: 8 },
        ],
    });
    const b = file("b", {
        parts: [
            { id: 11, size: 10 },
            { id: 2, size: 8 },
        ],
    });
    const t = tree([a, b]);
    const job = { kind: "recover", swaps, startedParts };
    assert.deepEqual(t.reconcile({ job, snapshot: { records: [a, b] } }), {
        state: "confirmed",
    });
    assert.deepEqual(
        t.reconcile({ job, snapshot: { records: [a, file("b")] } }),
        { state: "reapply", recordIds: ["b"] },
    );
    assert.deepEqual(
        t.reconcile({
            job,
            snapshot: {
                records: [
                    a,
                    file("b", {
                        parts: [
                            { id: 1, size: 10 },
                            { id: 9, size: 8 },
                        ],
                    }),
                ],
            },
        }),
        { state: "conflict", recordIds: ["b"] },
    );
});

test("reconcile refuses stale records when journal lacks original parts", () => {
    const t = tree([file("a")]);
    assert.deepEqual(
        t.reconcile({
            job: {
                kind: "recover",
                swaps: [{ fileIds: ["a"], oldId: 1, newId: 11 }],
            },
            snapshot: { records: t.records },
        }),
        { state: "conflict", recordIds: ["a"] },
    );
});

test("reconcile uses baseline persisted by the real journal", async () => {
    const rows = new Map();
    const store = {
        get: async (owner, id) =>
            structuredClone(rows.get(JSON.stringify([owner, id]))),
        list: async () => structuredClone([...rows.values()]),
        compareAndSet: async (owner, id, expected, row) => {
            const key = JSON.stringify([owner, id]);
            if ((rows.get(key)?.revision ?? null) !== expected) return false;
            rows.set(key, structuredClone(row));
            return true;
        },
    };
    const key = await crypto.subtle.generateKey(
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
    );
    const journal = createProtectJournal({ owner: "alice", key, store });
    await journal.startJob({
        jobId: "recover",
        fileId: "a",
        kind: "recover",
        plannedShards: [],
    });
    await journal.markSent("recover", {
        ordinal: 0,
        kind: "data",
        id: 11,
        size: 10,
    });
    await journal.markCommitted("recover", {
        startedParts,
        swaps: [{ fileIds: ["a"], oldId: 1, newId: 11 }],
    });
    const job = await journal.getJob("recover");
    const t = tree([file("a")]);
    assert.deepEqual(t.reconcile({ job, snapshot: { records: [file("a")] } }), {
        state: "reapply",
        recordIds: ["a"],
    });
    assert.deepEqual(
        t.reconcile({
            job,
            snapshot: {
                records: [
                    file("a", {
                        parts: [
                            { id: 1, size: 10 },
                            { id: 9, size: 8 },
                        ],
                    }),
                ],
            },
        }),
        { state: "conflict", recordIds: ["a"] },
    );
});

test("data swaps respect slice metadata", () => {
    const b = file("b", {
        parts: [
            { id: 1, size: 99, enc: "key", partsHash: "digest" },
            { id: 2, size: 8 },
        ],
    });
    const t = tree([file("a", { parity: parity() }), b, file("c")]);
    t.commitSwaps({
        recordId: "a",
        startedParts,
        swaps: [
            {
                kind: "data",
                ordinal: 0,
                oldId: 1,
                newId: 11,
                size: 10,
                enc: "key",
                partsHash: "digest",
            },
        ],
    });
    assert.deepEqual(t.records[1], b);
    assert.equal(t.records[2].parts[0].id, 11);
});

test("metadata mismatch on main record rejects all swaps before writing", () => {
    const t = tree([file("a", { parity: parity() })]);
    assert.throws(() => t.commitSwaps({ recordId: "a", startedParts, swaps: [
        { kind: "data", ordinal: 0, oldId: 1, newId: 11, size: 10, enc: "wrong", partsHash: "digest" },
        { kind: "index", oldId: 40, newId: 41 },
    ] }), errorCode("CHANGED"));
    assert.equal(t.calls.length, 0);
});

test("unguarded swaps without metadata stay on main record", () => {
    const t = tree([file("a", { parity: parity() }), file("b")]);
    t.commitSwaps({ recordId: "a", startedParts, swaps: [{ kind: "data", ordinal: 0, oldId: 1, newId: 11 }] });
    assert.equal(t.records[1].parts[0].id, 1);
});

test("one mismatched data swap excludes entire linked record during commit and reapply", () => {
    for (const field of ["size", "enc", "partsHash"]) {
        const a = file("a", { parity: parity() });
        const b = file("b", { parity: parity() });
        b.parts[0][field] = "different";
        const before = structuredClone(b);
        const t = tree([a, b]);
        const swaps = [
            { kind: "data", ordinal: 0, oldId: 1, newId: 11, size: 10, enc: "key", partsHash: "digest", fileIds: ["a", "b"] },
            { kind: "parity", ordinal: 0, oldId: 30, newId: 31, fileIds: ["a", "b"] },
            { kind: "index", oldId: 40, newId: 41, fileIds: ["a", "b"] },
        ];
        assert.deepEqual(t.commitSwaps({ recordId: "a", startedParts, swaps }), ["a"]);
        assert.deepEqual(t.records[1], before);
        const job = { fileId: "a", startedParts, swaps };
        assert.deepEqual(t.reconcile({ job, snapshot: { records: t.records } }), { state: "confirmed" });
        assert.deepEqual(t.reapply({ job, recordIds: ["b"] }), []);
        assert.deepEqual(t.records[1], before);
    }
});

test("duplicate old IDs exclude linked records and reject the main record", () => {
    const swap = { kind: "data", ordinal: 0, oldId: 1, newId: 11, size: 10, enc: "key", partsHash: "digest" };
    for (const duplicate of ["data", "parity"]) {
        const b = file("b", { parity: parity() });
        if (duplicate === "data") b.parts[1] = { id: 1, size: 8 };
        else b.parity.parts[0].id = 1;
        const before = structuredClone(b);
        const t = tree([file("a", { parity: parity() }), b]);
        const swaps = [swap, { kind: "index", oldId: 40, newId: 41 }];
        assert.ok(t.addressSwaps(swaps, "a").every((s) => !s.fileIds.includes("b")));
        assert.deepEqual(t.commitSwaps({ recordId: "a", startedParts, swaps }), ["a"]);
        assert.deepEqual(t.records[1], before);
        const job = { fileId: "a", startedParts, swaps: swaps.map((s) => ({ ...s, fileIds: ["a", "b"] })) };
        assert.deepEqual(t.reapply({ job, recordIds: ["b"] }), []);
        assert.deepEqual(t.records[1], before);

        const main = tree([file("b"), structuredClone(before)]);
        main.records[1].id = "a";
        const baseline = main.records[1].parts.map(({ id, size }) => ({ id, size }));
        assert.throws(() => main.commitSwaps({ recordId: "a", startedParts: baseline, swaps }), errorCode("CHANGED"));
        assert.equal(main.calls.length, 0);
    }
});
