import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as tree from "./tree.js";
import { messagesOf } from "./splitPlan.js";
import { allMessageIdsOf } from "./recoveryIds.js";

let records = [];
let deleted = [];
const doubles = {
    ...tree,
    messagesOf,
    allMessageIdsOf,
    getSnapshot: () => ({ records }),
    withConverted: (ids) => ids,
    cancelUploads: () => {},
    dropShares: async () => {},
    getClient: () => ({
        deleteMessages: async (_peer, ids) => deleted.push(...ids),
    }),
    getTelegramMode: async () => "private",
    removeRecords: async (ids) => {
        records = records.filter((r) => !ids.includes(r.id));
    },
    storyboardsOf: (items, ids) => [
        ...new Set(
            items
                .filter((r) => r.storyboard && ids.has(r.file_id))
                .map((r) => r.storyboard.message),
        ),
    ],
};
const source = (
    await readFile(new URL("./driveActions.js", import.meta.url), "utf8")
)
    .replace(/import\s+[\s\S]*?\s+from\s+["'][^"']+["'];/g, "")
    .replace(/export /g, "");
const names = Object.keys(doubles).join(", ");
globalThis.__deleteParityDoubles = doubles;
const actions = await import(
    `data:text/javascript,${encodeURIComponent(`const { ${names} } = globalThis.__deleteParityDoubles;\n${source}\nexport { deleteForever, emptyTrash };`)}`
);
delete globalThis.__deleteParityDoubles;

const parity = { parts: [{ id: 3 }, { id: 4 }], indexId: 5, retired: [6, 7] };
const split = {
    id: "a",
    type: "file",
    file_id: 1,
    parts: [{ id: 1 }, { id: 2 }],
};
const run = async (items, ids) => {
    records = items;
    deleted = [];
    await actions.deleteForever(ids);
    return deleted;
};

test("existing delete lists stay unchanged without parity", async () => {
    for (const [record, expected] of [
        [{ id: "a", type: "file", file_id: 1 }, [1]],
        [split, [1, 2]],
        [{ ...split, storyboard: { message: 8 } }, [1, 2, 8]],
        [
            { ...split, thumbnail: 9, thumbnailBlob: { message: 10 } },
            [1, 2, 9, 10],
        ],
    ])
        assert.deepEqual(await run([record], ["a"]), expected);
});

test("parity and all linked messages survive until last record is deleted", async () => {
    const first = { ...split, parity };
    const second = { ...first, id: "b" };
    assert.deepEqual(await run([first, second], ["a"]), []);
    deleted = [];
    await actions.deleteForever(["b"]);
    assert.deepEqual(deleted, [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(
        tree.messageIdsOf({ files: [first] }),
        [1, 2, 3, 4, 5, 6, 7],
    );
});

test("emptyTrash deletes only trashed records and respects live references", async () => {
    const first = { ...split, parity, trashedAt: 1 };
    records = [first, { ...first, id: "b", trashedAt: undefined }];
    deleted = [];
    await actions.emptyTrash();
    assert.deepEqual(deleted, []);
    assert.deepEqual(
        records.map((r) => r.id),
        ["b"],
    );
});

test("trash and restore only change tree records", async () => {
    const drive = await readFile(
        new URL("../services/drive.js", import.meta.url),
        "utf8",
    );
    const functions = drive.slice(
        drive.indexOf("export function trash("),
        drive.indexOf("/** Can `id` move"),
    );
    const state = new Map([["a", { ...split, parity }]]);
    globalThis.__trashParityDoubles = {
        withConverted: (ids) => ids,
        getRecord: (id) => state.get(id),
        put: (record) => state.set(record.id, record),
        markDirty: () => {},
    };
    const driveActions = await import(
        `data:text/javascript,${encodeURIComponent(`const { withConverted, getRecord, put, markDirty } = globalThis.__trashParityDoubles;\n${functions}`)}`
    );
    delete globalThis.__trashParityDoubles;
    deleted = [];
    driveActions.trash(["a"]);
    assert.ok(state.get("a").trashedAt);
    driveActions.restore(["a"]);
    assert.equal(state.get("a").trashedAt, undefined);
    assert.deepEqual(state.get("a").parity, parity);
    assert.deepEqual(deleted, []);
});
