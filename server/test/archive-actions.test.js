import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(
    new URL("../../src/components/drive/fileTypes.js", import.meta.url),
    "utf8",
);
const declaration = source.slice(
    source.indexOf("export function isZipFile"),
    source.indexOf("/** dataTransfer"),
);
const isZipFile = vm.runInNewContext(
    `${declaration.replace("export ", "")}\nisZipFile`,
);

test("ZIP extraction availability excludes incomplete, trash, and non-ZIP items", () => {
    const zip = { type: "file", file_id: 1, name: "archive.ZIP" };
    assert.equal(isZipFile(zip), true);
    for (const item of [
        null,
        { ...zip, type: "folder" },
        { ...zip, file_id: null },
        { ...zip, trashedAt: 1 },
        { ...zip, name: "archive.rar" },
        { ...zip, name: "archive.zip.exe" },
    ]) {
        assert.equal(isZipFile(item), false);
    }
});
