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

const archiveDeclaration = source.slice(
    source.indexOf("export function archiveKind"),
    source.indexOf("export function isZipFile"),
);
const { archiveKind, isArchiveFile } = vm.runInNewContext(
    `${archiveDeclaration.replaceAll(
        "export ",
        "",
    )}\n({ archiveKind, isArchiveFile })`,
);

test("archive extraction supports single-volume ZIP, RAR and 7z files", () => {
    const file = { type: "file", file_id: 1, name: "archive.ZIP" };
    for (const [name, kind] of [
        ["archive.ZIP", "zip"],
        ["archive.RAR", "rar"],
        ["archive.7Z", "7z"],
    ]) {
        assert.equal(archiveKind({ ...file, name }), kind);
        assert.equal(isArchiveFile({ ...file, name }), true);
    }
    for (const item of [
        null,
        { ...file, type: "folder" },
        { ...file, file_id: null },
        { ...file, trashedAt: 1 },
        ...[
            "archive.part1.rar",
            "archive.part01.rar",
            "archive.part2.rar",
            "archive.part02.rar",
            "archive.part10.rar",
            "archive.zip.exe",
        ].map((name) => ({ ...file, name })),
    ]) {
        assert.equal(archiveKind(item), null);
        assert.equal(isArchiveFile(item), false);
    }
});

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
