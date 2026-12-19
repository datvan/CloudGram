import test from "node:test";
import assert from "node:assert/strict";
import { canPersistPreview, isReadOnlyRecord } from "./readOnlyPreview.js";

const file = { id: "file", parent: "folder" };
const folder = { id: "folder", parent: "root" };
const root = { id: "root" };

test("live file", () =>
    assert.equal(isReadOnlyRecord(file, [file, folder, root]), false));
test("trashed or deleted file", () => {
    assert.equal(isReadOnlyRecord({ ...file, trashedAt: 1 }, []), true);
    assert.equal(isReadOnlyRecord({ ...file, deleted: true }, []), true);
});
test("file in trashed folder", () =>
    assert.equal(
        isReadOnlyRecord(file, [file, { ...folder, trashedAt: 1 }]),
        true,
    ));
test("deep deleted ancestor", () =>
    assert.equal(
        isReadOnlyRecord(file, [file, folder, { ...root, deleted: true }]),
        true,
    ));
test("cycle terminates and finds trash", () => {
    assert.equal(
        isReadOnlyRecord(file, [file, { ...folder, parent: "file" }]),
        false,
    );
    assert.equal(
        isReadOnlyRecord(file, [
            file,
            { ...folder, parent: "file", trashedAt: 1 },
        ]),
        true,
    );
});
test("missing parent", () => assert.equal(isReadOnlyRecord(file, []), false));
test("preview persistence is gated", () => {
    assert.equal(canPersistPreview(true, file, [file, folder, root]), false);
    assert.equal(
        canPersistPreview(false, file, [file, { ...folder, trashedAt: 1 }]),
        false,
    );
    assert.equal(canPersistPreview(false, file, [file, folder, root]), true);
    assert.equal(canPersistPreview(false, null, []), false);
});
