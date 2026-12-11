import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanTempStorage } from "../../src/services/archive/cleanTemp.js";

const uuid = (n) => `archive-0000000${n}-0000-4000-8000-000000000000`;
const file = (size, lastModified) => ({
    kind: "file",
    getFile: async () => ({ size, lastModified }),
});
const dir = (map) => ({
    kind: "directory",
    async *entries() {
        yield* map;
    },
    async getDirectoryHandle(name) {
        if (!map.has(name))
            throw new DOMException("missing", "NotFoundError");
        return map.get(name);
    },
    async removeEntry(name) {
        map.delete(name);
    },
});

test("cleans old temp entries, keeps fresh and locked ones", async () => {
    const downloads = new Map([
        ["old", file(5_000_000, 0)],
        ["fresh", file(1, 1_000_000)],
        [uuid(1), file(2_000_000, 1_000_000)],
        [uuid(2), file(3_000_000, 1_000_000)],
    ]);
    const rootMap = new Map([
        [uuid(3), dir(new Map([["f", file(4_000_000, 0)]]))],
        ["downloads", dir(downloads)],
    ]);
    const root = dir(rootMap);
    const held = new Set([`cloudgram:archive-temp:downloads/${uuid(2)}`]);
    const locks = {
        request: async (name, _opts, cb) => cb(held.has(name) ? null : {}),
    };
    const result = await cleanTempStorage({
        storage: { getDirectory: async () => root },
        locks,
        now: 1_000_000 + 1000,
    });
    assert.deepEqual([...downloads.keys()].sort(), ["fresh", uuid(2)].sort());
    assert.equal(rootMap.has(uuid(3)), false);
    assert.deepEqual(result, { removed: 3, bytes: 11_000_000 });
});
