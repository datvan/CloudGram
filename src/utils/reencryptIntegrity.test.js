import test from "node:test";
import assert from "node:assert/strict";
import { replaceRecord } from "../services/reencrypt.js";

test("replacing stored bytes clears integrity and restores it on rollback", async () => {
    for (const fail of [false, true]) {
        const record = {
            id: "file",
            file_id: 1,
            parts: [
                { id: 1, size: 1, partsHash: "old" },
                { id: 2, size: 1, partsHash: "old" },
            ],
            integrity: { state: "deep-ok" },
        };
        let current = record;
        let flushes = 0;
        const deps = {
            readPlain: async () => new Blob(["ab"]),
            uploadEncrypted: async () => ({
                message: { id: 3 },
                changes: {
                    parts: [
                        { id: 3, size: 1 },
                        { id: 4, size: 1 },
                    ],
                },
            }),
            getSnapshot: () => ({ records: [current] }),
            update: (_id, changes) => (current = { ...current, ...changes }),
            flush: async () => {
                if (fail && flushes++ === 0) throw new Error("save failed");
            },
            deleteMessages: async () => {},
        };
        const action = replaceRecord(record, {
            source: {},
            destination: {},
            deleteOriginal: false,
            deps,
        });
        if (fail) {
            await assert.rejects(action, /save failed/);
            assert.deepEqual(current.integrity, record.integrity);
            assert.deepEqual(current.parts, record.parts);
        } else {
            await action;
            assert.equal(current.integrity, undefined);
            assert.deepEqual(current.parts, [
                { id: 3, size: 1 },
                { id: 4, size: 1 },
            ]);
        }
    }
});
