import test from "node:test";
import assert from "node:assert/strict";
import { unreferencedOrphans } from "./orphans.js";

test("keeps only IDs absent from restorable records", () => {
    const snapshot = { records: [
        { type: "file", trashedAt: 1, file_id: 1, parity: { parts: [{ id: 2 }], indexId: 3, retired: [4] } },
        { type: "file", deleted: true, file_id: 5 },
    ] };
    assert.deepEqual(unreferencedOrphans([1, 2, 3, 4, 5, 6], snapshot), [5, 6]);
});
