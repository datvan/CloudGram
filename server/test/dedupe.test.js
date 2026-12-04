import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { checkDuplicates } from "../../src/services/dedupe.js";
import { createHashIndex } from "../../src/services/hashIndex.js";

const digest = (data) => createHash("sha256").update(data).digest("hex");
const source = (name, data) => Object.assign(new Blob([data]), { name });
const record = (id, data, extra = {}) => ({
    id,
    type: "file",
    file_id: id,
    size: Buffer.byteLength(data),
    sha256: digest(data),
    hashedSize: Buffer.byteLength(data),
    ...extra,
});
const makeIndex = (records = []) => {
    const snapshot = { records };
    return createHashIndex({ getSnapshot: () => snapshot, getScope: () => 1 });
};
const hash = async (file) => digest(Buffer.from(await file.arrayBuffer()));

test("compares full hashes, not names, and tracks earlier batch sources", async () => {
    const existing = record("existing", "abc", { name: "same" });
    const files = [
        source("same", "xyz"),
        source("other", "abc"),
        source("again", "xyz"),
        source("third", "xyz"),
    ];
    const result = await checkDuplicates(files, {
        index: makeIndex([existing]),
        hash,
    });
    assert.deepEqual(
        result.map((r) => r.status),
        ["unique", "confirmed", "confirmed", "confirmed"],
    );
    assert.deepEqual(result[1].matches, [existing]);
    assert.deepEqual(result[2].batchMatches, [files[0]]);
    assert.deepEqual(result[3].batchMatches, [files[0], files[2]]);
    assert.deepEqual(
        result.map((r) => r.file),
        files,
    );
    assert.equal(result[0].sha256, digest("xyz"));
    assert.equal(result[0].hashedSize, 3);
});

test("legacy and invalid metadata are candidates, known different hashes are not", async () => {
    const legacy = record("legacy", "abc", {
        sha256: undefined,
        hashedSize: undefined,
    });
    const invalid = record("invalid", "abc", { hashedSize: 2 });
    const different = record("different", "abc");
    const file = source("file", "xyz");
    const [candidate] = await checkDuplicates([file], {
        index: makeIndex([legacy, invalid, different]),
        hash,
    });
    assert.equal(candidate.status, "candidate");
    assert.deepEqual(candidate.matches, [legacy, invalid]);
    const [unique] = await checkDuplicates([file], {
        index: makeIndex([different]),
        hash,
    });
    assert.equal(unique.status, "unique");
    assert.deepEqual(unique.matches, []);
    const [confirmed] = await checkDuplicates([source("a", "abc")], {
        index: makeIndex([legacy, different]),
        hash,
    });
    assert.equal(confirmed.status, "confirmed");
    assert.deepEqual(confirmed.matches, [different]);
});

test("handles empty files and hashes sequentially with progress", async () => {
    const files = [
        source("empty", ""),
        source("nonempty", "a"),
        source("empty2", ""),
    ];
    const progress = [];
    let active = 0;
    const result = await checkDuplicates(files, {
        index: makeIndex(),
        hash: async (file, options) => {
            assert.equal(++active, 1);
            options.onProgress(0.5);
            const value = await hash(file);
            active--;
            return value;
        },
        onProgress: (file, fraction) => progress.push([file, fraction]),
    });
    assert.deepEqual(
        result.map((r) => r.status),
        ["unique", "unique", "confirmed"],
    );
    assert.deepEqual(result[2].batchMatches, [files[0]]);
    assert.deepEqual(
        progress,
        files.map((file) => [file, 0.5]),
    );
});

test("propagates errors and aborts without returning partial results", async () => {
    const files = [source("one", "a"), source("two", "b")];
    const error = new Error("hash failed");
    await assert.rejects(
        checkDuplicates(files, {
            index: makeIndex(),
            hash: async () => {
                throw error;
            },
        }),
        (e) => e === error,
    );
    const before = new AbortController();
    before.abort();
    await assert.rejects(
        checkDuplicates(files, {
            index: makeIndex(),
            signal: before.signal,
            hash: () => assert.fail("must not hash"),
        }),
        { name: "AbortError" },
    );
    const during = new AbortController();
    let calls = 0;
    await assert.rejects(
        checkDuplicates(files, {
            index: makeIndex(),
            signal: during.signal,
            hash: async () => {
                calls++;
                during.abort();
                return digest("a");
            },
        }),
        { name: "AbortError" },
    );
    assert.equal(calls, 1);
    const rejected = new AbortController();
    await assert.rejects(
        checkDuplicates(files, {
            index: makeIndex(),
            signal: rejected.signal,
            hash: async () => {
                rejected.abort();
                throw error;
            },
        }),
        { name: "AbortError" },
    );
    await assert.rejects(
        checkDuplicates([], {
            index: makeIndex(),
            signal: before.signal,
            hash,
        }),
        { name: "AbortError" },
    );
});
