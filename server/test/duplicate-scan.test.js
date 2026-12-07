import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { scanLibraryDuplicates } from "../../src/services/duplicateScan.js";

test("cached scans yield so stop requests run before the whole library finishes", async () => {
    const records = Array.from({ length: 5000 }, (_, index) =>
        file(`cached-${index}`, { sha256: "a".repeat(64), hashedSize: 3 }),
    );
    const f = fixture(records);
    const controller = new AbortController();
    let notifications = 0;
    const timer = setTimeout(() => controller.abort(), 0);
    try {
        const result = await scanLibraryDuplicates({
            ...f.options,
            signal: controller.signal,
            onProgress: () => {
                notifications++;
            },
        });
        assert.equal(result.status, "cancelled");
        assert.ok(result.scanned < records.length);
        assert.ok(
            notifications < 100,
            "progress must not render every cached file",
        );
        assert.equal(f.fetched.length, 0);
    } finally {
        clearTimeout(timer);
    }
});

test("cached scans remain responsive and report exact final counts without downloads", async () => {
    const records = Array.from({ length: 5000 }, (_, index) =>
        file(`cached-${index}`, { sha256: "a".repeat(64), hashedSize: 3 }),
    );
    const f = fixture(records);
    const progress = [];
    let heartbeat = false;
    const timer = setTimeout(() => {
        heartbeat = true;
    }, 0);
    try {
        const result = await scanLibraryDuplicates({
            ...f.options,
            onProgress: (value) => progress.push(value),
        });
        assert.equal(heartbeat, true);
        assert.equal(result.status, "complete");
        assert.equal(result.scanned, records.length);
        assert.equal(result.groups[0].items.length, records.length);
        assert.equal(progress.at(-1).scanned, records.length);
        assert.ok(progress.length < 100);
        assert.equal(f.fetched.length, 0);
    } finally {
        clearTimeout(timer);
    }
});
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const file = (id, extra = {}) => ({
    id,
    name: id,
    type: "file",
    file_id: id,
    size: 3,
    ...extra,
});
function fixture(records, bytes = {}) {
    let scope = {};
    let snapshot = { records };
    const fetched = [];
    const disposed = [];
    const options = {
        getSnapshot: () => snapshot,
        getScope: () => scope,
        hash: async (blob) => digest(Buffer.from(await blob.arrayBuffer())),
        update: (id, changes, config) => {
            assert.equal(config.preserveModifiedAt, true);
            const record = snapshot.records.find((item) => item.id === id);
            if (!record) return undefined;
            const next = { ...record, ...changes };
            snapshot = {
                records: snapshot.records.map((item) =>
                    item.id === id ? next : item,
                ),
            };
            return next;
        },
        flush: async () => {},
        fetchFile: async (id, message, config) => {
            assert.equal(config.quiet, true);
            assert.equal(config.owned, true);
            assert.equal(typeof config.assertCurrent, "function");
            config.assertCurrent();
            fetched.push(id);
            return {
                blob: new Blob([bytes[id] ?? "abc"]),
                dispose: async () => {
                    disposed.push(id);
                },
            };
        },
    };
    return {
        options,
        fetched,
        disposed,
        switchScope: () => {
            scope = {};
        },
        replace: (next) => {
            snapshot = { records: next };
        },
    };
}

test("legacy equal bytes with different names form groups with folder paths", async () => {
    const a = file("a", { parent: "folder", name: "report.pdf" });
    const b = file("b", { name: "copy.bin" });
    const f = fixture([{ id: "folder", type: "folder", name: "Docs" }, a, b]);
    const progress = [];
    const result = await scanLibraryDuplicates({
        ...f.options,
        onProgress: (p) => progress.push(p),
    });
    assert.equal(result.status, "complete");
    assert.equal(result.scanned, 2);
    assert.deepEqual(result.groups[0].items, [
        { record: a, path: "/Docs" },
        { record: b, path: "/" },
    ]);
    assert.deepEqual(f.fetched, ["a", "b"]);
    assert.deepEqual(f.disposed, ["a", "b"]);
    assert.equal(progress.at(-1).scanned, 2);
});

test("different bytes at equal sizes are not duplicates", async () => {
    const f = fixture([file("a"), file("b")], { b: "xyz" });
    const result = await scanLibraryDuplicates(f.options);
    assert.deepEqual(result.groups, []);
    assert.equal(result.unscanned, 0);
});

test("valid vault hashes avoid reads but still compare legacy candidates", async () => {
    const f = fixture([
        file("known", { sha256: digest("abc"), hashedSize: 3 }),
        file("different", { sha256: digest("xyz"), hashedSize: 3 }),
        file("legacy"),
        file("invalid", { sha256: "invalid", hashedSize: 3 }),
    ]);
    const result = await scanLibraryDuplicates(f.options);
    assert.deepEqual(f.fetched, ["legacy", "invalid"]);
    assert.deepEqual(
        result.groups[0].items.map(({ record }) => record.id),
        ["known", "legacy", "invalid"],
    );
});

test("only known different full hashes require no download", async () => {
    const f = fixture([
        file("a", { sha256: digest("abc"), hashedSize: 3 }),
        file("b", { sha256: digest("xyz"), hashedSize: 3 }),
    ]);
    assert.deepEqual((await scanLibraryDuplicates(f.options)).groups, []);
    assert.deepEqual(f.fetched, []);
});

test("trash and deleted descendants, pending and unique sizes never download", async () => {
    const f = fixture([
        { id: "trash", type: "folder", trashedAt: 1 },
        { id: "nested", type: "folder", parent: "trash" },
        file("hidden", { parent: "nested" }),
        { id: "deleted", type: "folder", deleted: true },
        file("deleted-child", { parent: "deleted" }),
        file("pending", { file_id: null }),
        file("pending-flag", { pending: true }),
        file("unique", { size: 100 }),
    ]);
    const result = await scanLibraryDuplicates(f.options);
    assert.equal(result.total, 1);
    assert.equal(result.scanned, 1);
    assert.equal(result.skippedUnique, 1);
    assert.equal(result.unscanned, 0);
    assert.deepEqual(f.fetched, []);
});

test("invalid completed file sizes remain unscanned with per-file errors and no reads", async () => {
    const missing = file("missing");
    delete missing.size;
    const invalid = [
        missing,
        ...[
            undefined,
            null,
            "3",
            NaN,
            Infinity,
            -1,
            1.5,
            Number.MAX_SAFE_INTEGER + 1,
        ].map((size, index) =>
            file(`invalid-${index}`, {
                size,
                sha256: digest("abc"),
                hashedSize: size,
            }),
        ),
    ];
    const f = fixture([...invalid, file("valid", { size: 0 })]);
    const progress = [];
    const result = await scanLibraryDuplicates({
        ...f.options,
        onProgress: (value) => progress.push(value),
        hash: async () => assert.fail("invalid metadata must never be hashed"),
    });
    assert.equal(result.status, "complete");
    assert.equal(result.total, invalid.length + 1);
    assert.equal(result.scanned, 1);
    assert.equal(result.skippedUnique, 1);
    assert.equal(result.unscanned, invalid.length);
    assert.deepEqual(
        result.errors.map(({ record, error }) => [record.id, error.message]),
        invalid.map((record) => [record.id, "duplicate_scan_invalid_size"]),
    );
    assert.ok(progress.every(({ total }) => total === invalid.length + 1));
    assert.deepEqual(result.groups, []);
    assert.deepEqual(f.fetched, []);
});

test("cancellation disposes the owned source and does not confirm unfinished reads", async () => {
    const f = fixture([file("a"), file("b")]);
    const controller = new AbortController();
    const result = await scanLibraryDuplicates({
        ...f.options,
        signal: controller.signal,
        hash: async () => {
            controller.abort();
            return digest("abc");
        },
    });
    assert.equal(result.status, "cancelled");
    assert.equal(result.unscanned, 2);
    assert.deepEqual(result.groups, []);
    assert.deepEqual(f.disposed, ["a"]);
});

for (const mutation of ["scope", "source", "ancestor"]) {
    test(`${mutation} change invalidates all groups and disposes current source`, async () => {
        const records = [
            { id: "folder", type: "folder", name: "Docs" },
            file("a"),
            file("b"),
            file("c"),
        ];
        const f = fixture(records);
        let calls = 0;
        const result = await scanLibraryDuplicates({
            ...f.options,
            hash: async () => {
                if (++calls === 3) {
                    if (mutation === "scope") f.switchScope();
                    else
                        f.replace(
                            records.map((record, i) =>
                                i === (mutation === "ancestor" ? 0 : 1)
                                    ? { ...record, name: "changed" }
                                    : record,
                            ),
                        );
                }
                return digest("abc");
            },
        });
        assert.equal(result.status, "stale");
        assert.deepEqual(result.groups, []);
        assert.deepEqual(f.disposed, ["a", "b", "c"]);
    });
}

test("post-scan changes invalidate the result before opening a record", async () => {
    const records = [file("a"), file("b")];
    const f = fixture(records);
    const result = await scanLibraryDuplicates(f.options);
    assert.equal(result.isCurrent(), true);
    f.replace([records[0]]);
    assert.equal(result.isCurrent(), false);
});

test("cleanup failures are visible and never confirm an affected file", async () => {
    const f = fixture([file("a"), file("b")]);
    const fetch = f.options.fetchFile;
    const result = await scanLibraryDuplicates({
        ...f.options,
        fetchFile: async (...args) => {
            const source = await fetch(...args);
            return {
                ...source,
                dispose: async () => {
                    await source.dispose();
                    throw new Error("cleanup_failed");
                },
            };
        },
    });
    assert.equal(result.errors.length, 2);
    assert.equal(result.errors[0].error.message, "cleanup_failed");
    assert.equal(result.unscanned, 2);
    assert.deepEqual(result.groups, []);
    assert.deepEqual(f.disposed, ["a", "b"]);
});

test("read/hash failures retain cleanup errors and continue serially", async () => {
    const f = fixture([file("a"), file("b")]);
    const fetch = f.options.fetchFile;
    const result = await scanLibraryDuplicates({
        ...f.options,
        hash: async () => {
            throw new Error("hash_failed");
        },
        fetchFile: async (...args) => {
            const source = await fetch(...args);
            return {
                ...source,
                dispose: async () => {
                    await source.dispose();
                    throw new Error("cleanup_failed");
                },
            };
        },
    });
    assert.equal(result.errors[0].error.message, "hash_failed");
    assert.equal(result.errors[0].error.cleanupError.message, "cleanup_failed");
    assert.deepEqual(f.disposed, ["a", "b"]);
});

test("cancelled hashing still reports failed cleanup", async () => {
    const f = fixture([file("a"), file("b")]);
    const controller = new AbortController();
    const fetch = f.options.fetchFile;
    const result = await scanLibraryDuplicates({
        ...f.options,
        signal: controller.signal,
        hash: async () => {
            controller.abort();
            throw new DOMException("Aborted", "AbortError");
        },
        fetchFile: async (...args) => {
            const source = await fetch(...args);
            assert.equal(args[2].signal, controller.signal);
            return {
                ...source,
                dispose: async () => {
                    await source.dispose();
                    throw new Error("cleanup_failed");
                },
            };
        },
    });
    assert.equal(result.status, "cancelled");
    assert.equal(result.errors[0].error.cleanupError.message, "cleanup_failed");
    assert.deepEqual(result.groups, []);
    assert.deepEqual(f.disposed, ["a"]);
});

for (const interruption of ["cancelled", "stale"]) {
    test(`${interruption} during disposal retains a cleanup-only failure`, async () => {
        const f = fixture([file("a"), file("b")]);
        const controller = new AbortController();
        const fetch = f.options.fetchFile;
        const cleanupError = new Error("cleanup_failed");
        const result = await scanLibraryDuplicates({
            ...f.options,
            signal: controller.signal,
            fetchFile: async (...args) => {
                const source = await fetch(...args);
                return {
                    ...source,
                    dispose: async () => {
                        await source.dispose();
                        if (interruption === "cancelled") controller.abort();
                        else f.switchScope();
                        throw cleanupError;
                    },
                };
            },
        });
        assert.equal(result.status, interruption);
        assert.equal(result.scanned, 0);
        assert.equal(result.unscanned, 2);
        assert.deepEqual(result.errors, [
            { record: f.options.getSnapshot().records[0], error: cleanupError },
        ]);
        assert.deepEqual(result.groups, []);
        assert.deepEqual(f.fetched, ["a"]);
        assert.deepEqual(f.disposed, ["a"]);
    });
}

test("unexpected decrypted size is unscanned rather than confirmed", async () => {
    const f = fixture([file("a"), file("b")], { a: "changed" });
    const result = await scanLibraryDuplicates(f.options);
    assert.equal(result.errors[0].error.message, "duplicate_scan_size_changed");
    assert.equal(result.unscanned, 1);
    assert.deepEqual(result.groups, []);
    assert.deepEqual(f.disposed, ["a", "b"]);
});

test("logout signal interrupts an in-flight hash and cleans owned source", async () => {
    const f = fixture([file("a"), file("b")]);
    const scopeController = new AbortController();
    const result = await scanLibraryDuplicates({
        ...f.options,
        getScopeSignal: () => scopeController.signal,
        hash: async (_blob, { signal }) => {
            return new Promise((_resolve, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason), {
                    once: true,
                });
                f.switchScope();
                scopeController.abort();
            });
        },
    });
    assert.equal(result.status, "stale");
    assert.deepEqual(result.groups, []);
    assert.deepEqual(f.disposed, ["a"]);
    assert.deepEqual(f.fetched, ["a"]);
});

test("persisted scan hashes survive reload and avoid all second-scan reads", async () => {
    const f = fixture([file("a"), file("b")]);
    let durable;
    f.options.flush = async () => {
        durable = JSON.parse(JSON.stringify(f.options.getSnapshot().records));
    };
    const first = await scanLibraryDuplicates(f.options);
    assert.equal(first.status, "complete");
    assert.equal(first.isCurrent(), true);
    assert.deepEqual(
        durable.map((record) => record.sha256),
        [digest("abc"), digest("abc")],
    );
    const reloaded = fixture(durable);
    const second = await scanLibraryDuplicates(reloaded.options);
    assert.equal(second.status, "complete");
    assert.equal(second.groups.length, 1);
    assert.deepEqual(reloaded.fetched, []);
});

test("cancelled scan persists completed files but never interrupted hashes", async () => {
    const f = fixture([file("a"), file("b"), file("c")]);
    const controller = new AbortController();
    let calls = 0;
    let durable;
    const result = await scanLibraryDuplicates({
        ...f.options,
        signal: controller.signal,
        hash: async () => {
            if (++calls === 2) controller.abort();
            return digest("abc");
        },
        flush: async () => {
            durable = f.options.getSnapshot().records;
        },
    });
    assert.equal(result.status, "cancelled");
    assert.equal(durable[0].sha256, digest("abc"));
    assert.equal(durable[1].sha256, undefined);
    assert.equal(durable[2].sha256, undefined);
});

test("failed persistence is reported and cannot claim a complete scan", async () => {
    const f = fixture([file("a"), file("b")]);
    const result = await scanLibraryDuplicates({
        ...f.options,
        flush: async () => {
            throw new Error("save_failed");
        },
    });
    assert.equal(result.status, "error");
    assert.equal(result.errors[0].error.message, "save_failed");
});

test("account switch during persistence invalidates results", async () => {
    const f = fixture([file("a"), file("b")]);
    const result = await scanLibraryDuplicates({
        ...f.options,
        flush: async () => {
            f.switchScope();
        },
    });
    assert.equal(result.status, "stale");
    assert.deepEqual(result.groups, []);
});

test("cleanup failure never persists the computed hash", async () => {
    const f = fixture([file("a"), file("b")]);
    const fetch = f.options.fetchFile;
    await scanLibraryDuplicates({
        ...f.options,
        fetchFile: async (...args) => {
            const source = await fetch(...args);
            return {
                ...source,
                dispose: async () => {
                    throw new Error("cleanup_failed");
                },
            };
        },
    });
    assert.equal(
        f.options.getSnapshot().records.some((record) => record.sha256),
        false,
    );
});

test("source changes during hashing never write stale hashes", async () => {
    const original = [file("a"), file("b")];
    const f = fixture(original);
    let writes = 0;
    const result = await scanLibraryDuplicates({
        ...f.options,
        hash: async () => {
            f.replace([
                { ...original[0], file_id: "replacement" },
                original[1],
            ]);
            return digest("abc");
        },
        update: () => {
            writes++;
        },
    });
    assert.equal(result.status, "stale");
    assert.equal(writes, 0);
    assert.deepEqual(result.groups, []);
});

for (const [name, folderId, recursive, expected] of [
    ["direct folder", "docs", false, ["a", "b"]],
    ["recursive folder", "docs", true, ["a", "b", "nested"]],
    ["root only", null, false, ["root-a", "root-b"]],
    [
        "recursive root",
        null,
        true,
        ["root-a", "root-b", "a", "b", "nested", "other"],
    ],
    [
        "whole library",
        undefined,
        false,
        ["root-a", "root-b", "a", "b", "nested", "other"],
    ],
    ["missing folder", "missing", true, []],
]) {
    test(`folder scope: ${name} never fetches or matches files outside scope`, async () => {
        const records = [
            { id: "docs", type: "folder", name: "Docs" },
            { id: "child", type: "folder", name: "Child", parent: "docs" },
            { id: "sibling", type: "folder", name: "Sibling" },
            {
                id: "trash",
                type: "folder",
                name: "Trash",
                parent: "docs",
                trashedAt: 1,
            },
            file("root-a"),
            file("root-b"),
            file("a", { parent: "docs" }),
            file("b", { parent: "docs" }),
            file("nested", { parent: "child" }),
            file("other", { parent: "sibling" }),
            file("hidden", { parent: "trash" }),
        ];
        const f = fixture(records);
        const result = await scanLibraryDuplicates({
            ...f.options,
            folderId,
            recursive,
        });
        assert.equal(result.status, "complete");
        assert.equal(result.total, expected.length);
        assert.deepEqual(f.fetched, expected);
        assert.deepEqual(
            result.groups.flatMap((group) =>
                group.items.map(({ record }) => record.id),
            ),
            expected,
        );
        const second = await scanLibraryDuplicates({
            ...f.options,
            folderId,
            recursive,
        });
        assert.equal(second.status, "complete");
        assert.deepEqual(f.fetched, expected);
    });
}

test("same-size file outside folder does not make a unique scoped file download", async () => {
    const f = fixture([
        { id: "docs", type: "folder", name: "Docs" },
        file("inside", { parent: "docs" }),
        file("outside"),
    ]);
    const result = await scanLibraryDuplicates({
        ...f.options,
        folderId: "docs",
    });
    assert.equal(result.total, 1);
    assert.equal(result.skippedUnique, 1);
    assert.deepEqual(f.fetched, []);
    assert.deepEqual(result.groups, []);
});
