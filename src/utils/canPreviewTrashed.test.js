import test from "node:test";
import assert from "node:assert/strict";
import { canPreviewTrashed } from "./canPreviewTrashed.js";

const previewKind = (item) => (item.name.endsWith(".png") ? "image" : null);
const file = { type: "file", name: "photo.png", file_id: 1, trashedAt: 1 };

test("trashed previewable file", () => {
    assert.equal(canPreviewTrashed(file, previewKind), true);
});

test("trashed folder", () => {
    assert.equal(
        canPreviewTrashed({ ...file, type: "folder" }, previewKind),
        false,
    );
});

test("trashed unsupported file", () => {
    assert.equal(
        canPreviewTrashed({ ...file, name: "file.zip" }, previewKind),
        false,
    );
});

test("trashed file without uploaded data", () => {
    assert.equal(
        canPreviewTrashed({ ...file, file_id: null }, previewKind),
        false,
    );
});

test("live file remains eligible for the normal path", () => {
    assert.equal(
        canPreviewTrashed({ ...file, trashedAt: null }, previewKind),
        true,
    );
});
