import test from "node:test";
import assert from "node:assert/strict";
import { replaceRecord, unsharedMessages } from "../services/reencrypt.js";

const old = {
    id: "a",
    file_id: 1,
    parts: [{ id: 1 }, { id: 2 }],
    parity: { parts: [{ id: 3 }], indexId: 4, retired: [5] },
};

test("replacement deletes old parity with slices, protects links, and rolls back only new messages", async () => {
    for (const shared of [false, true])
        for (const fail of [false, true])
            for (const deleteOriginal of [false, true]) {
                let current = old;
                let flushes = 0;
                const deleted = [];
                const linked = { ...old, id: "b" };
                const deps = {
                    readPlain: async () => new Blob(["x"]),
                    uploadEncrypted: async (_record, _blob, { resume }) => {
                        resume.pieces = [{ id: 10 }, { id: 11 }];
                        return {
                            message: { id: 10 },
                            messages: [10, 11],
                            changes: { parts: [{ id: 10 }, { id: 11 }] },
                        };
                    },
                    getSnapshot: () => ({
                        records: shared ? [current, linked] : [current],
                    }),
                    update: (_id, changes) =>
                        (current = { ...current, ...changes }),
                    flush: async () => {
                        if (fail && flushes++ === 0)
                            throw new Error("save failed");
                    },
                    deleteMessages: async (_client, ids) =>
                        deleted.push(...ids),
                };
                const result = replaceRecord(old, {
                    source: {},
                    destination: {},
                    deps,
                    deleteOriginal,
                });
                if (fail) {
                    await assert.rejects(result, /save failed/);
                    assert.deepEqual(current.parity, old.parity);
                    assert.deepEqual(deleted, [10, 11]);
                } else {
                    await result;
                    assert.equal(current.parity, undefined);
                    assert.deepEqual(
                        deleted,
                        deleteOriginal && !shared ? [1, 2, 3, 4, 5] : [],
                    );
                }
            }
});

test("reference scan recognizes media and parity ids without changing delete candidates", () => {
    assert.deepEqual(
        unsharedMessages(old, [
            {
                id: "b",
                thumbnail: 3,
                parity: { parts: [{ id: 2 }], indexId: 4 },
            },
        ]),
        [1, 5],
    );
    assert.deepEqual(
        unsharedMessages(
            { id: "a", file_id: 1, storyboard: { message: 8 } },
            [],
        ),
        [1],
    );
});
