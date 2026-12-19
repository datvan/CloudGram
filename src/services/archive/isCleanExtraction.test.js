import test from "node:test";
import assert from "node:assert/strict";
import { isCleanExtraction } from "./isCleanExtraction.js";

const clean = {
    stored: 1,
    failed: 0,
    skippedDuplicates: 0,
    rejected: 0,
    cancelled: false,
    sourceTrashed: true,
};

for (const [name, changes, trashOriginal, expected] of [
    ["duplicates skipped", { skippedDuplicates: 893 }, true, true],
    ["zero uploaded", { stored: 0 }, true, true],
    ["failed file", { failed: 1 }, true, false],
    ["unsafe entry", { rejected: 1 }, true, false],
    ["cleanup failure", { cleanupError: new Error() }, true, false],
    ["trash requested but not trashed", { sourceTrashed: false }, true, false],
    ["trash not requested", { sourceTrashed: false }, false, true],
    ["cancelled", { cancelled: true }, true, false],
    ["trash failure", { sourceTrashError: new Error() }, true, false],
    ["trash uncertain", { sourceTrashUncertain: true }, true, false],
    [
        "trash rollback failure",
        { sourceTrashRollbackError: new Error() },
        true,
        false,
    ],
]) {
    test(name, () => {
        assert.equal(
            isCleanExtraction({ ...clean, ...changes }, { trashOriginal }),
            expected,
        );
    });
}
