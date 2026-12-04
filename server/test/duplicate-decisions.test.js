import test from "node:test";
import assert from "node:assert/strict";
import {
    applyDuplicateDecisions,
    decideRemaining,
    validBasename,
} from "../../src/services/duplicateDecisions.js";

test("mixed decisions retain identity and nested parent without mutation", () => {
    const first = { name: "same.txt", webkitRelativePath: "a/same.txt" };
    const second = { name: "same.txt", webkitRelativePath: "b/same.txt" };
    const third = { name: "skip.txt" };
    const entries = [
        { file: first },
        { file: second, path: "nested/folder/same.txt", handle: 1 },
        { file: third },
    ];
    const result = applyDuplicateDecisions(entries, [
        { action: "keep" },
        { action: "rename", name: "  new.txt  " },
        { action: "skip" },
    ]);
    assert.deepEqual(
        result.map(({ file, name, path }) => ({ file, name, path })),
        [
            { file: first, name: "same.txt", path: "a/same.txt" },
            { file: second, name: "new.txt", path: "nested/folder/new.txt" },
        ],
    );
    assert.equal(result[1].handle, 1);
    assert.deepEqual(entries[1], {
        file: second,
        path: "nested/folder/same.txt",
        handle: 1,
    });
    assert.equal(second.name, "same.txt");
});

test("invalid basenames are rejected", () => {
    for (const name of [
        "",
        "  ",
        ".",
        " .. ",
        "a/b",
        "a\\b",
        "a\u0000b",
        "a\u007fb",
    ]) {
        assert.equal(validBasename(name), false);
        assert.throws(() =>
            applyDuplicateDecisions(
                [{ file: { name: "x" } }],
                [{ action: "rename", name }],
            ),
        );
    }
    assert.equal(validBasename("file.txt"), true);
});

test("apply to all covers only remaining items for skip and keep", () => {
    for (const action of ["skip", "keep"]) {
        const previous = [{ action: "rename", name: "old" }, null, null];
        assert.deepEqual(decideRemaining(previous, 1, { action }, true), [
            previous[0],
            { action },
            { action },
        ]);
        assert.deepEqual(previous, [
            { action: "rename", name: "old" },
            null,
            null,
        ]);
    }
    assert.throws(() =>
        decideRemaining([null, null], 0, { action: "rename", name: "x" }, true),
    );
    assert.deepEqual(
        decideRemaining([null, null], 0, { action: "rename", name: " x " }),
        [{ action: "rename", name: "x" }, null],
    );
    assert.throws(() =>
        applyDuplicateDecisions([{ file: { name: "x" } }], [null]),
    );
});
