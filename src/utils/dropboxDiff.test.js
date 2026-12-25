import { test } from "node:test";
import assert from "node:assert/strict";
import { planDropboxUpdate } from "./dropboxDiff.js";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const root = { id: "r", type: "folder", name: "root" };
const file = (id, path, extra = {}) => ({
    id,
    type: "file",
    name: id,
    parent: "r",
    file_id: id,
    size: 10,
    dropbox: { root: "r", path, size: 10 },
    ...extra,
});

test("three existing and two new files", () => {
    const result = planDropboxUpdate(
        [root, file("a", "a"), file("b", "b"), file("c", "c")],
        "r",
        ["a", "b", "c", "d", "e"].map((path) => ({ path, size: 10 })),
    );
    assert.deepEqual(result, {
        fresh: [
            { path: "d", size: 10 },
            { path: "e", size: 10 },
        ],
        kept: 3,
        changed: [],
        adopt: [],
    });
});

test("source survives rename, move, trash, incomplete upload and recompression", () => {
    const records = [
        root,
        file("a", "renamed", { name: "different" }),
        file("b", "moved", { parent: null }),
        file("c", "trash", { trashedAt: 1, file_id: null }),
        file("d", "cut", { file_id: null }),
        file("e", "media", { size: 2 }),
        file("f", "changed"),
    ];
    const result = planDropboxUpdate(
        records,
        "r",
        ["renamed", "moved", "trash", "cut", "media", "changed"].map(
            (path) => ({ path, size: path === "changed" ? 11 : 10 }),
        ),
    );
    assert.deepEqual(result, {
        fresh: [{ path: "cut", size: 10, recordId: "d" }],
        kept: 4,
        changed: ["changed"],
        adopt: [],
    });
});

test("adopts nested unlinked paths with NFC comparison and prefers completed records", () => {
    const records = [
        root,
        { id: "dir", type: "folder", name: "cafe\u0301", parent: "r" },
        { id: "pending", type: "file", name: "x", parent: "dir", size: 10 },
        {
            id: "done",
            type: "file",
            name: "x",
            parent: "dir",
            size: 10,
            file_id: 0,
        },
        {
            id: "other",
            type: "file",
            name: "other",
            parent: "r",
            file_id: 1,
            size: 10,
            dropbox: { root: "r", path: "elsewhere" },
        },
    ];
    assert.deepEqual(
        planDropboxUpdate(records, "r", [
            { path: "café/x", size: 10 },
            { path: "other", size: 10 },
        ]),
        {
            fresh: [{ path: "other", size: 10 }],
            kept: 1,
            changed: [],
            adopt: [{ id: "done", path: "café/x", size: 10 }],
        },
    );
});

test("cycles and trashed ancestors never match current paths; source tombstones ignored", () => {
    const records = [
        root,
        { id: "a", type: "folder", name: "a", parent: "b" },
        { id: "b", type: "folder", name: "b", parent: "a" },
        { id: "x", type: "file", name: "x", parent: "a" },
        {
            id: "trash",
            type: "folder",
            name: "trash",
            parent: "r",
            trashedAt: 1,
        },
        file("z", "z", { parent: "trash", file_id: null }),
        {
            id: "dead",
            deleted: true,
            type: "file",
            dropbox: { root: "r", path: "dead" },
        },
    ];
    assert.deepEqual(
        planDropboxUpdate(records, "r", [
            { path: "a/b/x", size: 1 },
            { path: "z", size: 10 },
            { path: "dead", size: 1 },
        ]),
        {
            fresh: [
                { path: "a/b/x", size: 1 },
                { path: "dead", size: 1 },
            ],
            kept: 1,
            changed: [],
            adopt: [],
        },
    );
});

test("resume preserves newer metadata and restores missing source metadata", async () => {
    const drive = await readFile(
        new URL("../services/drive.js", import.meta.url),
        "utf8",
    );
    const resume = await readFile(
        new URL("../services/uploadResume.js", import.meta.url),
        "utf8",
    );
    const extract = (text, start, end) => {
        const normalized = text.replaceAll("\r\n", "\n");
        return normalized
            .slice(normalized.indexOf(start), normalized.indexOf(end))
            .replaceAll("export function", "function");
    };
    const records = new Map();
    let writes = 0;
    const context = vm.createContext({
        records,
        Date,
        uuid4: () => "generated",
        put: (record) => records.set(record.id, record),
        markDirty: () => {},
        getRecord: (id) => records.get(id),
        wasDeleted: () => false,
        getSnapshot: () => ({ byId: records }),
        isHidden: () => false,
        update: (id, changes, options) => {
            assert.equal(options.preserveModifiedAt, true);
            writes++;
            const record = { ...records.get(id), ...changes };
            records.set(id, record);
            return record;
        },
    });
    vm.runInContext(
        extract(
            drive,
            "export function createFolder",
            "function hashMetadata",
        ) +
            extract(
                drive,
                "function hashMetadata",
                "export function linkFile",
            ) +
            extract(
                drive,
                "export function mergeDropbox",
                "export function rename",
            ) +
            extract(resume, "function ensureRecord", "// Saved Messages"),
        context,
    );
    const merge = vm.runInContext("mergeDropbox", context);
    const ensure = vm.runInContext("ensureRecord", context);
    const current = {
        id: "f",
        type: "file",
        dropbox: { root: "new", path: "new" },
    };
    const folder = {
        id: "d",
        type: "folder",
        dropbox: { root: "new", path: "dir" },
    };
    records.set("f", current);
    records.set("d", folder);
    assert.equal(merge(current, undefined), current);
    assert.equal(merge(current, { root: "new" }), current);
    assert.equal(merge(undefined, { root: "old" }), undefined);
    ensure({
        id: "f",
        entry: {
            folders: [{ id: "d", dropbox: { root: "old" } }],
            record: { dropbox: { root: "old" } },
        },
    });
    ensure({ id: "f", entry: {} });
    assert.equal(writes, 0);
    assert.equal(records.get("f").dropbox.root, "new");
    assert.equal(records.get("d").dropbox.root, "new");
    records.delete("f");
    records.delete("d");
    const entry = {
        folders: [
            { id: "d", name: "dir", dropbox: { root: "r", path: "dir" } },
        ],
        record: {
            name: "file",
            size: 2,
            dropbox: { root: "r", path: "dir/file", size: 2 },
        },
    };
    assert.equal(ensure({ id: "f", entry }), true);
    assert.deepEqual(records.get("d").dropbox, entry.folders[0].dropbox);
    assert.deepEqual(records.get("f").dropbox, entry.record.dropbox);
    delete records.get("f").dropbox;
    delete records.get("d").dropbox;
    ensure({ id: "f", entry });
    assert.equal(writes, 2);
    assert.equal(records.get("f").dropbox.path, "dir/file");
    assert.equal(records.get("d").dropbox.path, "dir");
});

test("rule two reports changed and unfinished matches for adoption", () => {
    const records = [
        root,
        { id: "x", type: "file", name: "x", parent: "r", size: 1, file_id: 2 },
        { id: "y", type: "file", name: "y", parent: "r", size: 1 },
    ];
    const files = [
        { path: "x", size: 2 },
        { path: "y", size: 1 },
    ];
    const first = planDropboxUpdate(records, "r", files);
    assert.deepEqual(first, {
        fresh: [{ path: "y", size: 1, recordId: "y" }],
        kept: 0,
        changed: ["x"],
        adopt: [
            { id: "x", path: "x", size: 1 },
            { id: "y", path: "y", size: 1 },
        ],
    });
    const adopted = records.map((record) => {
        const source = first.adopt.find((item) => item.id === record.id);
        return source
            ? {
                  ...record,
                  dropbox: { root: "r", path: source.path, size: source.size },
              }
            : record;
    });
    assert.deepEqual(planDropboxUpdate(adopted, "r", files), {
        fresh: [{ path: "y", size: 1, recordId: "y" }],
        kept: 0,
        changed: ["x"],
        adopt: [],
    });
});
