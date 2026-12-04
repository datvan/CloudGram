import { test } from "node:test";
import assert from "node:assert/strict";
import { planArchiveEntries } from "../../src/services/archive/extractPlan.js";

const file = (id, name, extra = {}) => ({
    id,
    name,
    size: 1,
    directory: false,
    ...extra,
});
const dir = (id, name) => ({ id, name, size: 0, directory: true });

test("rejects unsafe paths and special types before building a tree", () => {
    const entries = [
        "../x",
        "a/../x",
        "a\\..\\x",
        "/x",
        "C:foo",
        "\\\\server\\x",
        "a\0b",
        "a\x1fb",
        "a\u0085b",
    ].map((name, id) => file(id, name));
    entries.push(
        file(9, "link", { symlink: true }),
        file(10, "device", { type: "device" }),
    );
    const result = planArchiveEntries(entries);
    assert.deepEqual(
        result.outcomes.map((o) => o.reason),
        [
            "traversal",
            "traversal",
            "traversal",
            "absolute_path",
            "absolute_path",
            "absolute_path",
            "control_character",
            "control_character",
            "control_character",
            "unsupported_type",
            "unsupported_type",
        ],
    );
    assert.deepEqual(result.folders, []);
    assert.deepEqual(result.files, []);
});

test("builds nested tree and keeps explicit empty folders", () => {
    const plan = planArchiveEntries([
        file(1, "a//./b.txt"),
        dir(2, "a/empty/"),
        dir(3, "a/"),
    ]);
    assert.deepEqual(
        plan.folders.map(({ name, parentId, entryId }) => [
            name,
            parentId,
            entryId,
        ]),
        [
            ["a", null, 3],
            ["empty", plan.folders[0].id, 2],
        ],
    );
    assert.equal(plan.files[0].parentId, plan.folders[0].id);
    assert.equal(plan.outcomes[0].status, "sanitized");
    assert.equal(plan.files[0].entryId, 1);
});

test("renames duplicate, case, Unicode and file-folder collisions without overwriting", () => {
    const entries = [
        file(1, "A"),
        file(2, "a"),
        file(3, "A"),
        file(4, "é"),
        file(5, "e\u0301"),
        file(6, "folder"),
        file(7, "folder/child"),
        dir(8, "empty"),
        dir(9, "empty"),
    ];
    const plan = planArchiveEntries(entries);
    assert.deepEqual(
        plan.files.map((x) => x.name),
        ["A", "a (2)", "A (3)", "é", "é (2)", "folder", "child"],
    );
    assert.deepEqual(
        plan.folders.map((x) => x.name),
        ["folder (2)", "empty", "empty (2)"],
    );
    assert.equal(plan.files[6].parentId, plan.folders[0].id);
    assert.equal(plan.outcomes[6].renamed, true);
    assert.deepEqual(plan, planArchiveEntries(entries));
});

test("enforces directory depth and validates IDs and options", () => {
    const plan = planArchiveEntries(
        [file(1, "a/b/c"), dir(2, "a/b"), file(1, "z"), file(3, "a/b")],
        { maxDepth: 1 },
    );
    assert.deepEqual(
        plan.outcomes.map((o) => o.reason),
        ["depth_limit", "depth_limit", undefined, undefined],
    );
    assert.throws(() => planArchiveEntries([], { maxDepth: 0 }), RangeError);
    assert.equal(
        planArchiveEntries([file(1, "x"), file(1, "y")]).outcomes[1].reason,
        "invalid_or_duplicate_id",
    );
});
