import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseKeepers } from "./duplicateClean.js";

const hash = "a".repeat(64);
const file = (id, extra = {}) => ({
    id,
    type: "file",
    file_id: id,
    size: 10,
    hashedSize: 10,
    sha256: hash,
    createdAt: 1,
    ...extra,
});
const scan = (records, extra = {}) => ({
    status: "complete",
    unscanned: 0,
    isCurrent: () => true,
    groups: [{ size: 10, items: records.map((record) => ({ record })) }],
    ...extra,
});
const select = (records, extra = {}, tree = records) =>
    chooseKeepers(scan(records, extra), tree, 100);

test("one group keeps one copy and counts space", () => {
    const plan = select([file("a"), file("b"), file("c")]);
    assert.deepEqual(plan.ids, ["b", "c"]);
    assert.equal(plan.bytes, 20);
    assert.deepEqual(
        plan.groups[0].keep.map((r) => r.id),
        ["a"],
    );
});
test("active shares take priority and all shared copies are kept", () => {
    assert.deepEqual(select([file("a"), file("b", { share: {} })]).ids, ["a"]);
    assert.deepEqual(
        select([file("a", { share: {} }), file("b", { share: {} }), file("c")])
            .ids,
        ["c"],
    );
    assert.deepEqual(
        select([file("a", { share: { expiresAt: 99 } }), file("b")]).ids,
        ["b"],
    );
});
test("oldest then smallest id wins", () => {
    assert.deepEqual(select([file("a", { createdAt: 2 }), file("b")]).ids, [
        "a",
    ]);
    assert.deepEqual(select([file("b"), file("a")]).ids, ["b"]);
});
test("converted companions and their linked originals are excluded", () => {
    const records = [file("a"), file("b"), file("c", { convertedFrom: "a" })];
    assert.deepEqual(select(records).ids, []);
    const extra = file("d");
    assert.deepEqual(select([...records, extra]).ids, ["d"]);
});
test("trashed, pending, missing or changed members skip the group", () => {
    const records = [file("a"), file("b")];
    for (const change of [
        { trashedAt: 1 },
        { pending: true },
        { size: 11 },
        { sha256: "b".repeat(64) },
    ]) {
        const plan = select(records, {}, [
            records[0],
            { ...records[1], ...change },
        ]);
        assert.deepEqual(plan.ids, []);
        assert.equal(plan.skipped, 1);
    }
    assert.equal(select(records, {}, [records[0]]).skipped, 1);
});
test("an unverified group member prevents cleanup", () => {
    const records = [file("a"), file("b")];
    assert.equal(
        select(records, {}, [
            records[0],
            { ...records[1], hashedSize: undefined },
        ]).skipped,
        1,
    );
});
test("stale, cancelled and partial scans cannot clean", () => {
    const records = [file("a"), file("b")];
    for (const extra of [
        { status: "cancelled" },
        { status: "stale" },
        { status: "error" },
        { isCurrent: () => false },
        { unscanned: 1 },
    ]) {
        const plan = select(records, extra);
        assert.deepEqual(plan.ids, []);
        assert.equal(plan.skipped, 1);
    }
});
