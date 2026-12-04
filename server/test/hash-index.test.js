import assert from "node:assert/strict";
import test from "node:test";
import { createHashIndex } from "../../src/services/hashIndex.js";

const hash = "a".repeat(64);
const file = (id, extra = {}) => ({
    id,
    type: "file",
    size: 3,
    file_id: 1,
    ...extra,
});

test("indexes live completed files by size and valid full hash", () => {
    const records = [
        file("valid", { sha256: hash, hashedSize: 3 }),
        file("linked", { sha256: hash, hashedSize: 3 }),
        file("legacy"),
        file("uppercase", { sha256: hash.toUpperCase(), hashedSize: 3 }),
        file("short", { sha256: hash.slice(1), hashedSize: 3 }),
        file("wrong-size", { sha256: hash, hashedSize: 2 }),
        file("pending", { file_id: null }),
        file("negative", { size: -1 }),
        file("fraction", { size: 1.5 }),
        file("unsafe", { size: Number.MAX_SAFE_INTEGER + 1 }),
        file("zero", { size: 0, file_id: 0, sha256: hash, hashedSize: 0 }),
        file("deleted", { deleted: true }),
        file("trash", { trashedAt: 1 }),
        { id: "bin", type: "folder", trashedAt: 1 },
        { id: "nested", type: "folder", parent: "bin" },
        file("hidden", { parent: "nested" }),
    ];
    const before = structuredClone(records);
    const index = createHashIndex({
        getSnapshot: () => ({ records }),
        getScope: () => "account",
    });
    assert.deepEqual(
        index.lookupSize(3).map((r) => r.id),
        ["valid", "linked", "legacy", "uppercase", "short", "wrong-size"],
    );
    assert.deepEqual(
        index.lookupHash(3, hash).map((r) => r.id),
        ["valid", "linked"],
    );
    assert.deepEqual(
        index.lookupHash(0, hash).map((r) => r.id),
        ["zero"],
    );
    assert.deepEqual(index.lookupHash(3, hash.toUpperCase()), []);
    assert.deepEqual(records, before);
});

test("keeps repeated object references as separate entries", () => {
    const record = file("same", { sha256: hash, hashedSize: 3 });
    const snapshot = { records: [record, record] };
    const index = createHashIndex({
        getSnapshot: () => snapshot,
        getScope: () => "account",
    });
    assert.deepEqual(index.lookupSize(3), [record, record]);
    assert.deepEqual(index.lookupHash(3, hash), [record, record]);
});

test("invalidates on snapshot and account identity, and clears cached references", () => {
    let scope = {};
    let snapshot = {
        records: [file("one", { name: "old", sha256: hash, hashedSize: 3 })],
    };
    let reads = 0;
    const index = createHashIndex({
        getSnapshot: () => {
            reads++;
            return snapshot;
        },
        getScope: () => scope,
    });
    const result = index.lookupSize(3);
    result.pop();
    assert.equal(index.lookupSize(3).length, 1);
    snapshot = {
        records: [file("one", { name: "new", sha256: hash, hashedSize: 3 })],
    };
    assert.equal(index.lookupHash(3, hash)[0].name, "new");
    snapshot = { records: [] };
    assert.deepEqual(index.lookupSize(3), []);
    snapshot = { records: [file("two")] };
    assert.equal(index.lookupSize(3)[0].id, "two");
    // Same snapshot object, new account: rebuild instead of keeping old index.
    snapshot.records = [file("other")];
    scope = {};
    assert.equal(index.lookupSize(3)[0].id, "other");
    scope = null;
    const beforeNull = reads;
    assert.deepEqual(index.lookupSize(3), []);
    assert.equal(reads, beforeNull);
    scope = {};
    assert.equal(index.lookupSize(3)[0].id, "other");
    snapshot.records = [file("after-clear")];
    index.clear();
    assert.equal(index.lookupSize(3)[0].id, "after-clear");
});
