import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const load = (path) =>
    readFileSync(new URL(path, import.meta.url), "utf8")
        .replace(/import\s[\s\S]*?\sfrom\s["'][^"']+["'];\s*/g, "")
        .replace(/export /g, "");

const plan = load("../../src/services/archive/extractPlan.js");
const code = load("../../src/services/archive/extractArchive.js");
const hashIndex = load("../../src/services/hashIndex.js");
const dedupe = load("../../src/services/dedupe.js");

function setup({ entries, outcomes = [], scopes, dup } = {}) {
    const log = [];
    const folders = [];
    const staged = new Set();
    let scopeCalls = 0;
    const scopeA = {};
    const records = new Map([
        ["r", { id: "r", name: "pack.zip", parent: "p" }],
    ]);
    const deps = {
        markTrashPending: () => {
            log.push("pending");
            return () => log.push("pending-clear");
        },
        getRecord: (id) => records.get(id),
        records: () => [...records.values()],
        trash: (ids) => {
            log.push("trash");
            for (const id of ids)
                records.set(id, { ...records.get(id), trashedAt: 123 });
        },
        update: (id, changes) => {
            log.push("rollback");
            records.set(id, { ...records.get(id), ...changes });
        },
        flush: async () => {
            log.push("flush");
        },
        fetchSource: async () => ({
            blob: new Blob(["zip"]),
            dispose: async () => log.push("source-dispose"),
        }),
        createReader: () => ({
            list: async () => entries,
            extract: (id) => `stream:${id}`,
            close: () => log.push("reader-close"),
        }),
        createStaging: async () => ({
            write: async (id) => {
                staged.add(id);
                log.push(`write:${id}`);
            },
            getFile: async (id) => new Blob([`bytes-${id}`]),
            remove: async (id) => {
                staged.delete(id);
                log.push(`remove:${id}`);
            },
            dispose: async () => log.push("staging-dispose"),
        }),
        createFolder: (name, parent) => {
            const folder = { id: `f${folders.length}`, name, parent };
            folders.push(folder);
            return folder;
        },
        enqueueTracked: (options) => {
            const outcome =
                outcomes[log.filter((l) => l.startsWith("up:")).length];
            log.push(`up:${options.name}:${options.parentID}`);
            assert.ok(staged.size >= 1, "source still staged during upload");
            return {
                completion: Promise.resolve(outcome ?? "stored"),
                cancel: () => Promise.resolve("cancelled"),
            };
        },
        scope: () => (scopes ? scopes(++scopeCalls) : scopeA),
        scopeSignal: () => undefined,
        siblings: () => [{ name: "pack" }],
        findDuplicates: async (file) => {
            const sha256 = await file.text();
            const match = {
                id: `duplicate:${sha256}`,
                name: "old.txt",
                type: "file",
                file_id: `message:${sha256}`,
                size: 1,
                hashedSize: 1,
                sha256,
            };
            if (dup?.(file)) records.set(match.id, match);
            return {
                status: dup?.(file) ? "confirmed" : "unique",
                sha256,
                matches: dup?.(file) ? [match] : [],
            };
        },
    };
    return { deps, log, folders, staged };
}

const run = (s, args = {}) => {
    const context = vm.createContext({
        File,
        validBasename: (name) =>
            typeof name === "string" && name.trim() && !/[\\/]/.test(name),
        Blob,
        DOMException,
        Set,
        Map,
        Math,
        getSnapshot: s.getSnapshot ?? (() => ({ records: [] })),
        hashBlob:
            s.hashBlob ??
            (async (file) =>
                (await file.text()).endsWith("0")
                    ? "a".repeat(64)
                    : "b".repeat(64)),
        createFolder() {},
        getRecord() {},
        trash() {},
        update() {},
        flush() {},
        uploadScope() {},
        uploadScopeSignal() {},
        enqueueTrackedUpload() {},
        fetchArchiveSource() {},
        createArchiveStaging() {},
        createZipReader() {},
    });
    const api = vm.runInContext(
        `${hashIndex}\n${dedupe}\n${plan}\n${code}\n;({extractArchive, archiveFolderName})`,
        context,
    );
    return api.extractArchive(
        { id: "r", name: "pack.zip", parent: "p" },
        { deps: s.deps, uploadWindow: 2, ...args },
    );
};

const files = [
    { id: 0, name: "d/a.txt", size: 1, directory: false },
    { id: 1, name: "b.txt", size: 1, directory: false },
];

test("streams one file at a time and removes only settled sources", async () => {
    const s = setup({ entries: files });
    const result = await run(s);
    assert.equal(result.stored, 2);
    assert.equal(result.failed, 0);
    assert.deepEqual(
        s.folders.map((f) => f.name),
        ["pack (2)", "d"],
    );
    assert.equal(s.folders[0].parent, "p");
    assert.equal(s.folders[1].parent, "f0");
    const order = s.log.filter((l) => /^(write|up|remove)/.test(l));
    assert.deepEqual(order, [
        "write:0",
        "up:a.txt:f1",
        "write:1",
        "remove:0",
        "up:b.txt:f0",
        "remove:1",
    ]);
    assert.ok(s.log.indexOf("reader-close") > s.log.indexOf("up:b.txt:f0"));
    assert.equal(s.log.filter((item) => item === "reader-close").length, 1);
    assert.deepEqual(s.log.slice(-2), ["staging-dispose", "source-dispose"]);
});

test("a failed upload is counted and the rest continue", async () => {
    const s = setup({ entries: files, outcomes: ["failed"] });
    const result = await run(s);
    assert.equal(result.failed, 1);
    assert.equal(result.stored, 1);
});

test("cancelled upload stops extraction and still disposes", async () => {
    const s = setup({ entries: files, outcomes: ["scope-changed"] });
    const result = await run(s);
    assert.equal(result.cancelled, true);
    assert.equal(s.log.filter((l) => l.startsWith("write")).length, 2);
    assert.deepEqual(s.log.slice(-2), ["staging-dispose", "source-dispose"]);
});

test("account change between files stops before the next write", async () => {
    const other = {};
    const s = setup({
        entries: files,
        scopes: (n) => (n > 4 ? other : s0),
    });
    const s0 = {};
    await assert.rejects(run(s), { code: "archive_scope_changed" });
    assert.ok(s.log.filter((l) => l.startsWith("write")).length < 2);
    assert.deepEqual(s.log.slice(-2), ["staging-dispose", "source-dispose"]);
});

test("unsafe entries are rejected and counted, an empty result errors", async () => {
    const s = setup({
        entries: [
            { id: 0, name: "../x", size: 1, directory: false },
            { id: 1, name: "ok.txt", size: 1, directory: false },
        ],
    });
    const result = await run(s);
    assert.equal(result.rejected, 1);
    assert.equal(result.stored, 1);
    const empty = setup({
        entries: [{ id: 0, name: "../x", size: 1, directory: false }],
    });
    await assert.rejects(run(empty), { code: "archive_empty" });
    assert.deepEqual(empty.log.slice(-2), ["reader-close", "source-dispose"]);
});

test("no account scope refuses to start", async () => {
    const s = setup({ entries: files, scopes: () => null });
    await assert.rejects(run(s), { code: "archive_scope_changed" });
    assert.equal(s.log.length, 0);
});

test("confirmed duplicate can be skipped or kept, staging removed either way", async () => {
    for (const answer of ["skip", "keep"]) {
        const asked = [];
        const s = setup({ entries: files, dup: () => true });
        const result = await run(s, {
            onDuplicate: async (found) => {
                asked.push(found.name);
                return answer;
            },
        });
        assert.equal(asked.length, 2);
        assert.equal(result.skippedDuplicates, answer === "skip" ? 2 : 0);
        assert.equal(result.stored, answer === "skip" ? 0 : 2);
        assert.equal(s.staged.size, 0);
        assert.equal(
            s.log.filter((l) => l.startsWith("up:")).length,
            answer === "skip" ? 0 : 2,
        );
    }
});

test("without a duplicate handler nothing is hashed or skipped", async () => {
    let looked = 0;
    const s = setup({ entries: files, dup: () => (looked++, true) });
    const result = await run(s);
    assert.equal(looked, 0);
    assert.equal(result.stored, 2);
});

test("apply remaining skips duplicates once and preserves their folder tree", async () => {
    const s = setup({ entries: files, dup: () => true });
    let asked = 0;
    const result = await run(s, {
        onDuplicate: async () => {
            asked++;
            return { action: "skip", applyAll: "skip" };
        },
    });
    assert.equal(asked, 1);
    assert.equal(result.skippedDuplicates, 2);
    assert.equal(result.stored, 0);
    assert.deepEqual(
        s.folders.map((folder) => folder.name),
        ["pack (2)", "d"],
    );
});

test("renamed duplicate uploads with the chosen basename", async () => {
    const s = setup({ entries: [files[0]], dup: () => true });
    const result = await run(s, {
        onDuplicate: async () => ({ action: "rename", name: "new.txt" }),
    });
    assert.equal(result.stored, 1);
    assert.ok(s.log.includes("up:new.txt:f1"));
});

test("cancel in duplicate prompt never uploads and disposes staging", async () => {
    const s = setup({ entries: files, dup: () => true });
    const result = await run(s, {
        onDuplicate: async () => ({ action: "cancel" }),
    });
    assert.equal(result.cancelled, true);
    assert.equal(
        s.log.some((line) => line.startsWith("up:")),
        false,
    );
    assert.deepEqual(s.log.slice(-3), [
        "reader-close",
        "staging-dispose",
        "source-dispose",
    ]);
});

test("unsafe renamed duplicate rejects without uploading", async () => {
    const s = setup({ entries: files, dup: () => true });
    await assert.rejects(
        run(s, {
            onDuplicate: async () => ({ action: "rename", name: "../bad" }),
        }),
        /Invalid basename/,
    );
    assert.equal(
        s.log.some((line) => line.startsWith("up:")),
        false,
    );
});

test("mixed encrypted ZIP asks for password before staging or uploading", async () => {
    const s = setup({ entries: [files[0], { ...files[1], encrypted: true }] });
    await assert.rejects(run(s), { code: "zip_password" });
    assert.equal(
        s.log.some((line) => /^(write|up):/.test(line)),
        false,
    );
    assert.equal(s.folders.length, 0);
    assert.deepEqual(s.log, ["reader-close", "source-dispose"]);
});

test("internal duplicate is detected even when its earlier upload failed", async () => {
    const s = setup({ entries: files, outcomes: ["failed"] });
    s.deps.createStaging = async () => ({
        write: async (id) => s.staged.add(id),
        getFile: async () => new Blob(["same bytes"]),
        remove: async (id) => s.staged.delete(id),
        dispose: async () => {},
    });
    let asked = 0;
    const result = await run(s, {
        onDuplicate: async () => {
            asked++;
            return { action: "skip" };
        },
    });
    assert.equal(asked, 1);
    assert.equal(result.failed, 1);
    assert.equal(result.skippedDuplicates, 1);
});

test("scope change while allocating staging cannot create empty folders", async () => {
    const s = setup({
        entries: [{ id: 0, name: "empty/", directory: true, size: 0 }],
    });
    let scope = {};
    s.deps.scope = () => scope;
    s.deps.createStaging = async () => {
        scope = {};
        return { dispose: async () => {} };
    };
    await assert.rejects(run(s), { code: "archive_scope_changed" });
    assert.equal(s.folders.length, 0);
});

test("trash defaults off and never flushes or trashes the original", async () => {
    const s = setup({ entries: files });
    const result = await run(s);
    assert.equal(result.sourceTrashed, false);
    assert.equal(result.sourceRetainedReason, "not-requested");
    assert.equal(s.log.includes("trash"), false);
    assert.equal(s.log.includes("flush"), false);
});

test("opt-in trash waits for all outputs, cleanup and persistence", async () => {
    const s = setup({ entries: files });
    const result = await run(s, { trashOriginal: true });
    assert.equal(result.stored, 2);
    assert.equal(result.sourceTrashed, true);
    assert.equal(result.sourceRetainedReason, null);
    assert.deepEqual(s.log.slice(-7), [
        "staging-dispose",
        "source-dispose",
        "flush",
        "pending",
        "trash",
        "flush",
        "pending-clear",
    ]);
    assert.equal(s.deps.getRecord("r").trashedAt, 123);
});

test("confirmed duplicate skips permit opt-in trash after persistence", async () => {
    const s = setup({ entries: files, dup: () => true });
    const result = await run(s, {
        trashOriginal: true,
        onDuplicate: async () => "skip",
    });
    assert.equal(result.skippedDuplicates, 2);
    assert.equal(result.stored, 0);
    assert.equal(result.sourceTrashed, true);
});

for (const outcome of ["failed", "cancelled", "scope-changed"])
    test(`${outcome} upload retains the opted-in source`, async () => {
        const s = setup({ entries: files, outcomes: [outcome] });
        const result = await run(s, { trashOriginal: true });
        assert.equal(result.sourceTrashed, false);
        assert.equal(s.log.includes("trash"), false);
    });

test("rejected entries retain the opted-in source", async () => {
    const s = setup({
        entries: [...files, { id: 2, name: "../bad", size: 1 }],
    });
    const result = await run(s, { trashOriginal: true });
    assert.equal(result.rejected, 1);
    assert.equal(result.sourceTrashed, false);
    assert.equal(s.log.includes("trash"), false);
});

for (const phase of ["staging", "source"])
    test(`${phase} cleanup failure retains the source and finishes other cleanup`, async () => {
        const s = setup({ entries: files });
        const key = phase === "staging" ? "createStaging" : "fetchSource";
        const create = s.deps[key];
        s.deps[key] = async (...args) => ({
            ...(await create(...args)),
            dispose: async () => {
                throw new Error(`${phase}_cleanup_failed`);
            },
        });
        const result = await run(s, { trashOriginal: true });
        assert.equal(result.cleanupError.message, `${phase}_cleanup_failed`);
        assert.equal(result.sourceTrashed, false);
        assert.equal(s.log.includes("trash"), false);
        assert.ok(
            s.log.includes(
                `${phase === "staging" ? "source" : "staging"}-dispose`,
            ),
        );
    });

test("output persistence failure retains source without trash", async () => {
    const s = setup({ entries: files });
    s.deps.flush = async () => {
        throw new Error("save_failed");
    };
    const result = await run(s, { trashOriginal: true });
    assert.equal(result.sourceTrashError.message, "save_failed");
    assert.equal(s.log.includes("trash"), false);
});

test("trash persistence failure rolls back only trash, preserving concurrent edits", async () => {
    const s = setup({ entries: files });
    let calls = 0;
    s.deps.flush = async () => {
        if (++calls === 2) {
            s.deps.update("r", { name: "renamed.zip" });
            throw new Error("trash_save_failed");
        }
    };
    const result = await run(s, { trashOriginal: true });
    assert.equal(result.sourceTrashed, false);
    assert.equal(result.sourceTrashError.message, "trash_save_failed");
    assert.equal(s.deps.getRecord("r").trashedAt, undefined);
    assert.equal(s.deps.getRecord("r").name, "renamed.zip");
    assert.equal(calls, 3);
});

test("rollback never overwrites a concurrent trash operation", async () => {
    const s = setup({ entries: files });
    let calls = 0;
    s.deps.flush = async () => {
        if (++calls === 2) {
            s.deps.update("r", { trashedAt: 456 });
            throw new Error("trash_save_failed");
        }
    };
    const result = await run(s, { trashOriginal: true });
    assert.equal(result.sourceTrashed, false);
    assert.equal(s.deps.getRecord("r").trashedAt, 456);
});

test("rollback persistence failure is reported explicitly", async () => {
    const s = setup({ entries: files });
    let calls = 0;
    s.deps.flush = async () => {
        if (++calls > 1) throw new Error("save_failed");
    };
    const result = await run(s, { trashOriginal: true });
    assert.equal(result.sourceTrashed, false);
    assert.equal(result.sourceTrashRollbackError.message, "save_failed");
    assert.equal(s.deps.getRecord("r").trashedAt, undefined);
});

for (const event of ["logout", "cancel", "mutation"])
    test(`${event} during final output persistence retains original`, async () => {
        const s = setup({ entries: files });
        let scope = {};
        s.deps.scope = () => scope;
        const abort = new AbortController();
        s.deps.flush = async () => {
            if (event === "logout") scope = null;
            if (event === "cancel") abort.abort();
            if (event === "mutation") s.deps.update("r", { name: "new.zip" });
        };
        const result = await run(s, {
            trashOriginal: true,
            signal: abort.signal,
        });
        assert.equal(result.sourceTrashed, false);
        assert.ok(result.sourceTrashError);
        assert.equal(s.log.includes("trash"), false);
    });

test("mutation during trash flush is retained without losing the concurrent edit", async () => {
    const s = setup({ entries: files });
    let calls = 0;
    s.deps.flush = async () => {
        if (++calls === 2) s.deps.update("r", { name: "new.zip" });
    };
    const result = await run(s, { trashOriginal: true });
    assert.equal(result.sourceTrashed, false);
    assert.equal(result.sourceTrashError.message, "archive_source_changed");
    assert.equal(s.deps.getRecord("r").name, "new.zip");
    assert.equal(s.deps.getRecord("r").trashedAt, undefined);
});

test("duplicate prompt cancellation retains opted-in source", async () => {
    const s = setup({ entries: files, dup: () => true });
    const result = await run(s, {
        trashOriginal: true,
        onDuplicate: async () => "cancel",
    });
    assert.equal(result.cancelled, true);
    assert.equal(result.sourceTrashed, false);
    assert.equal(s.log.includes("trash"), false);
});

test("abort during cleanup retains opted-in source", async () => {
    const s = setup({ entries: files });
    const abort = new AbortController();
    const fetch = s.deps.fetchSource;
    s.deps.fetchSource = async (...args) => ({
        ...(await fetch(...args)),
        dispose: async () => abort.abort(),
    });
    const result = await run(s, { trashOriginal: true, signal: abort.signal });
    assert.equal(result.sourceTrashed, false);
    assert.equal(s.log.includes("trash"), false);
});

test("logout during dispatched trash flush never rolls back into a later account", async () => {
    const s = setup({ entries: files });
    let calls = 0;
    let scope = {};
    s.deps.scope = () => scope;
    s.deps.flush = async () => {
        if (++calls === 2) scope = null;
    };
    const result = await run(s, { trashOriginal: true });
    assert.equal(result.sourceTrashed, false);
    assert.equal(result.sourceTrashUncertain, true);
    assert.equal(result.sourceTrashError.code, "archive_scope_changed");
    assert.equal(s.log.includes("rollback"), false);
    assert.equal(calls, 2);
});

test("staging removal failure retains original and still disposes both sources", async () => {
    const s = setup({ entries: files });
    const create = s.deps.createStaging;
    s.deps.createStaging = async (...args) => ({
        ...(await create(...args)),
        remove: async () => {
            throw new Error("staging_remove_failed");
        },
    });
    await assert.rejects(
        run(s, { trashOriginal: true }),
        /staging_remove_failed/,
    );
    assert.equal(s.log.includes("trash"), false);
    assert.deepEqual(s.log.slice(-2), ["staging-dispose", "source-dispose"]);
});

for (const mutation of [
    "trashed",
    "deleted",
    "ancestor",
    "size",
    "hash",
    "content",
])
    test(`skipped duplicate ${mutation} before trash retains source`, async () => {
        const s = setup({ entries: [files[1]], dup: () => true });
        s.deps.flush = async () => {
            const id = "duplicate:bytes-1";
            const changes = {
                trashed: { trashedAt: 1 },
                deleted: { deleted: true },
                ancestor: { parent: "hidden" },
                size: { size: 2 },
                hash: { sha256: "changed" },
                content: { file_id: "replaced" },
            };
            s.deps.update(id, changes[mutation]);
            if (mutation === "ancestor")
                s.deps.update(id, { parent: "missing-parent" });
        };
        const result = await run(s, {
            trashOriginal: true,
            onDuplicate: async () => "skip",
        });
        assert.equal(result.sourceTrashed, false);
        assert.equal(
            result.sourceTrashError.message,
            "archive_duplicate_changed",
        );
        assert.equal(s.log.includes("trash"), false);
    });

test("pending marker failure retains source without dispatch", async () => {
    const s = setup({ entries: files });
    s.deps.markTrashPending = () => {
        throw new Error("storage_denied");
    };
    const result = await run(s, { trashOriginal: true });
    assert.equal(result.sourceTrashError.message, "storage_denied");
    assert.equal(s.log.includes("trash"), false);
});

test("finalizing is emitted before trash and pending warning clears after settlement", async () => {
    const s = setup({ entries: files });
    const result = await run(s, {
        trashOriginal: true,
        onProgress: ({ phase }) => {
            if (phase === "finalizing") s.log.push("finalizing");
        },
    });
    assert.equal(result.sourceTrashed, true);
    assert.ok(s.log.indexOf("pending") < s.log.indexOf("finalizing"));
    assert.ok(s.log.indexOf("finalizing") < s.log.indexOf("trash"));
    assert.equal(s.log.at(-1), "pending-clear");
});

test("cancellation immediately before trash dispatch retains source", async () => {
    const s = setup({ entries: files });
    const abort = new AbortController();
    const result = await run(s, {
        trashOriginal: true,
        signal: abort.signal,
        onProgress: ({ phase }) => {
            if (phase === "finalizing") abort.abort();
        },
    });
    assert.equal(result.sourceTrashed, false);
    assert.equal(s.log.includes("trash"), false);
    assert.equal(s.log.at(-1), "pending-clear");
});

test("duplicate disappearing during trash persistence rolls source back", async () => {
    const s = setup({ entries: [files[1]], dup: () => true });
    let calls = 0;
    s.deps.flush = async () => {
        if (++calls === 2)
            s.deps.update("duplicate:bytes-1", { deleted: true });
    };
    const result = await run(s, {
        trashOriginal: true,
        onDuplicate: async () => "skip",
    });
    assert.equal(result.sourceTrashed, false);
    assert.equal(result.sourceTrashError.message, "archive_duplicate_changed");
    assert.equal(s.deps.getRecord("r").trashedAt, undefined);
});

test("logout during rollback flush preserves the pending warning", async () => {
    const s = setup({ entries: files });
    let scope = {};
    let calls = 0;
    s.deps.scope = () => scope;
    s.deps.flush = async () => {
        calls++;
        if (calls === 2) throw new Error("trash_save_failed");
        if (calls === 3) scope = null;
    };
    const result = await run(s, { trashOriginal: true });
    assert.equal(result.sourceTrashed, false);
    assert.equal(result.sourceTrashError.message, "trash_save_failed");
    assert.equal(result.sourceTrashUncertain, true);
    assert.equal(calls, 3);
    assert.ok(s.log.includes("pending"));
    assert.equal(s.log.includes("pending-clear"), false);
});

for (const phase of ["list", "staging", "extract", "upload", "abort"])
    test(`${phase} failure closes reader before disposing source`, async () => {
        const s = setup({ entries: files });
        const failure = new Error(`${phase}_failed`);
        const abort = new AbortController();
        const createReader = s.deps.createReader;
        s.deps.createReader = (...args) => {
            const reader = createReader(...args);
            if (phase === "list")
                reader.list = async () => {
                    throw failure;
                };
            if (phase === "extract")
                reader.extract = () => {
                    throw failure;
                };
            if (phase === "abort") {
                reader.list = async () => {
                    abort.abort(failure);
                    return files;
                };
            }
            return reader;
        };
        if (phase === "staging")
            s.deps.createStaging = async () => {
                throw failure;
            };
        if (phase === "upload")
            s.deps.enqueueTracked = () => ({
                completion: Promise.reject(failure),
                cancel() {},
            });
        await assert.rejects(
            run(s, { signal: abort.signal, trashOriginal: true }),
            (error) => error === failure,
        );
        assert.equal(s.log.filter((item) => item === "reader-close").length, 1);
        assert.ok(
            s.log.indexOf("reader-close") < s.log.indexOf("source-dispose"),
        );
        assert.equal(s.log.includes("trash"), false);
    });

test("reader close failure retains original and still cleans staging and source", async () => {
    const s = setup({ entries: files });
    const createReader = s.deps.createReader;
    s.deps.createReader = (...args) => ({
        ...createReader(...args),
        close: () => {
            s.log.push("reader-close");
            throw new Error("reader_cleanup_failed");
        },
    });
    const result = await run(s, { trashOriginal: true });
    assert.equal(result.cleanupError.message, "reader_cleanup_failed");
    assert.equal(result.sourceRetainedReason, "cleanup-error");
    assert.equal(result.sourceTrashed, false);
    assert.equal(s.log.includes("trash"), false);
    assert.ok(s.log.indexOf("reader-close") > s.log.indexOf("up:b.txt:f0"));
    assert.equal(s.log.filter((item) => item === "reader-close").length, 1);
    assert.deepEqual(s.log.slice(-2), ["staging-dispose", "source-dispose"]);
});

test("readers without close remain compatible", async () => {
    const s = setup({ entries: files });
    const createReader = s.deps.createReader;
    s.deps.createReader = (...args) => {
        const reader = createReader(...args);
        delete reader.close;
        return reader;
    };
    const result = await run(s, { trashOriginal: true });
    assert.equal(result.stored, 2);
    assert.equal(result.sourceTrashed, true);
});

test("duplicate checks reuse unchanged snapshot scans across extracted files", async () => {
    const s = setup({ entries: files });
    delete s.deps.findDuplicates;
    let scans = 0;
    const snapshot = {
        get records() {
            scans++;
            return [];
        },
    };
    s.getSnapshot = () => snapshot;
    const result = await run(s, {
        onDuplicate: () => assert.fail("distinct files must not prompt"),
    });
    assert.equal(result.stored, 2);
    assert.equal(scans, 2, "only the index's two record passes are needed");
});

test("reused duplicate index observes a snapshot changed after the first upload", async () => {
    const s = setup({ entries: files });
    delete s.deps.findDuplicates;
    let snapshot = { records: [] };
    s.getSnapshot = () => snapshot;
    const enqueue = s.deps.enqueueTracked;
    s.deps.enqueueTracked = (options) => {
        snapshot = {
            records: [
                {
                    id: "new-duplicate",
                    name: "new.txt",
                    type: "file",
                    file_id: "message",
                    size: 7,
                    hashedSize: 7,
                    sha256: "b".repeat(64),
                },
            ],
        };
        return enqueue(options);
    };
    const asked = [];
    const result = await run(s, {
        onDuplicate: ({ matches }) => {
            asked.push(matches[0].id);
            return "skip";
        },
    });
    assert.deepEqual(asked, ["new-duplicate"]);
    assert.equal(result.stored, 1);
    assert.equal(result.skippedDuplicates, 1);
});

test("scope change during duplicate hashing never prompts or uploads into the new scope", async () => {
    const s = setup({ entries: files });
    delete s.deps.findDuplicates;
    let scope = {};
    s.deps.scope = () => scope;
    s.getSnapshot = () => ({ records: [] });
    s.hashBlob = async () => {
        scope = null;
        return "a".repeat(64);
    };
    await assert.rejects(
        run(s, {
            onDuplicate: () => assert.fail("stale scope must not prompt"),
        }),
        { code: "archive_scope_changed" },
    );
    assert.equal(
        s.log.some((item) => item.startsWith("up:")),
        false,
    );
    assert.deepEqual(s.log.slice(-3), [
        "reader-close",
        "staging-dispose",
        "source-dispose",
    ]);
});

const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
};

test("quota reserves the sum before writes, prompts or metadata", async () => {
    const s = setup({ entries: files });
    s.deps.createStaging = async ({ requiredBytes }) => {
        assert.equal(requiredBytes, 2);
        throw new Error("archive_quota");
    };
    await assert.rejects(
        run(s, {
            trashOriginal: true,
            onDuplicate: () => assert.fail("quota cannot prompt"),
        }),
        /archive_quota/,
    );
    assert.equal(s.folders.length, 0);
    assert.equal(
        s.log.some((item) => /^(write|up|trash)/.test(item)),
        false,
    );
});

test("unsafe aggregate size never allocates staging", async () => {
    const s = setup({
        entries: files.map((file) => ({
            ...file,
            size: Number.MAX_SAFE_INTEGER,
        })),
    });
    s.deps.createStaging = () => assert.fail("overflow cannot allocate");
    await assert.rejects(run(s), /archive_size_overflow/);
    assert.equal(s.folders.length, 0);
});

test("late CRC failure stops later files, prompts and trash", async () => {
    const s = setup({ entries: files });
    const create = s.deps.createStaging;
    s.deps.createStaging = async (...args) => {
        const staging = await create(...args);
        return {
            ...staging,
            write: async (id, ...rest) => {
                if (id === 1) throw new Error("zip_crc");
                await staging.write(id, ...rest);
            },
        };
    };
    await assert.rejects(
        run(s, {
            trashOriginal: true,
            onDuplicate: () =>
                assert.fail("CRC must precede duplicate decisions"),
        }),
        /zip_crc/,
    );
    assert.deepEqual(
        s.log.filter((item) => item.startsWith("up:")),
        ["up:a.txt:f1"],
    );
    assert.equal(s.log.includes("trash"), false);
    assert.deepEqual(s.log.slice(-3), [
        "reader-close",
        "staging-dispose",
        "source-dispose",
    ]);
});

test("progress separates download, complete extraction and settled uploads", async () => {
    const s = setup({ entries: files, outcomes: ["failed"], dup: () => true });
    const events = [];
    const fetch = s.deps.fetchSource;
    s.deps.fetchSource = (...args) => {
        assert.equal(events[0].phase, "download");
        return fetch(...args);
    };
    await run(s, {
        onProgress: (event) => events.push(event),
        onDuplicate: ({ name }) => (name === "b.txt" ? "skip" : "keep"),
    });
    const extract = events.filter((event) => event.phase === "extract");
    assert.equal(extract.at(-1).index, 2);
    const firstUpload = events.findIndex((event) => event.phase === "upload");
    assert.ok(firstUpload > 0);
    const uploads = events.filter((event) => event.phase === "upload");
    assert.equal(uploads.at(-1).index, 2);
    assert.ok(uploads.every((event) => event.total === 2 && event.name));
});

test("two uploads refill out of order without exceeding their window", async () => {
    const entries = Array.from({ length: 4 }, (_, id) => ({
        id,
        name: `${id}.txt`,
        size: 1,
        directory: false,
    }));
    const s = setup({ entries });
    const jobs = [];
    const gates = Array.from({ length: 4 }, deferred);
    let active = 0;
    let maximum = 0;
    s.deps.enqueueTracked = ({ name }) => {
        const id = Number(name.split(".")[0]);
        active++;
        maximum = Math.max(maximum, active);
        const completion = gates[id].promise.finally(() => active--);
        jobs.push(id);
        if (jobs.length === 2) setTimeout(() => gates[1].resolve("stored"), 0);
        return { completion, cancel: () => gates[id].resolve("cancelled") };
    };
    const progress = [];
    const task = run(s, {
        onProgress: (event) => {
            if (event.phase !== "upload") return;
            progress.push(event);
            if (event.index === 1) gates[0].resolve("stored");
            if (jobs.includes(2)) gates[2].resolve("stored");
            if (jobs.includes(3)) gates[3].resolve("stored");
        },
    });
    // Resolve the last queued job when its enqueue has no later producer event.
    const enqueue = s.deps.enqueueTracked;
    s.deps.enqueueTracked = (options) => {
        const tracked = enqueue(options);
        if (options.name === "3.txt") gates[3].resolve("stored");
        return tracked;
    };
    const result = await task;
    assert.equal(result.stored, 4);
    assert.equal(maximum, 2);
    assert.deepEqual(jobs, [0, 1, 2, 3]);
    assert.equal(progress.find((event) => event.index === 1).name, "1.txt");
});

for (const failure of [
    "reject",
    "abort",
    "scope",
    "prompt-reject",
    "prompt-cancel",
])
    test(`${failure} drains both tracked uploads before staging disposal`, async () => {
        const entries = [
            ...files,
            { id: 2, name: "third.txt", size: 1, directory: false },
        ];
        const s = setup({ entries });
        const abort = new AbortController();
        const scope = new AbortController();
        s.deps.scopeSignal = () => scope.signal;
        const gates = [deferred(), deferred()];
        const launched = deferred();
        const cancelledJobs = [];
        let count = 0;
        s.deps.enqueueTracked = () => {
            const id = count++;
            if (count === 2) launched.resolve();
            return {
                completion: gates[id].promise.finally(() =>
                    s.log.push(`settled:${id}`),
                ),
                cancel: async () => {
                    cancelledJobs.push(id);
                    gates[id].resolve("cancelled");
                    await gates[id].promise;
                    s.log.push(`cancelled:${id}`);
                },
            };
        };
        s.deps.findDuplicates = async (file) => ({
            status: "confirmed",
            sha256: await file.text(),
            matches: [{ name: "existing" }],
        });
        const task = run(s, {
            signal: abort.signal,
            trashOriginal: true,
            onDuplicate: ({ name }) => {
                if (name !== "third.txt") return "keep";
                if (failure === "prompt-reject")
                    throw new Error("prompt_failed");
                if (failure === "prompt-cancel") return "cancel";
                return new Promise(() => {});
            },
        });
        const observed =
            failure === "prompt-cancel"
                ? task
                : assert.rejects(
                      task,
                      failure === "reject"
                          ? /upload_failed/
                          : failure === "prompt-reject"
                          ? /prompt_failed/
                          : failure === "scope"
                          ? /archive_scope_changed/
                          : /aborted/,
                  );
        await launched.promise;
        if (failure === "reject") gates[0].reject(new Error("upload_failed"));
        if (failure === "abort") abort.abort(new Error("aborted"));
        if (failure === "scope") scope.abort();
        await observed;
        assert.equal(count, 2);
        assert.ok(cancelledJobs.length >= 1);
        for (const id of [0, 1])
            assert.ok(
                s.log.indexOf(`settled:${id}`) <
                    s.log.indexOf("staging-dispose"),
            );
        for (const id of cancelledJobs)
            assert.ok(
                s.log.indexOf(`cancelled:${id}`) <
                    s.log.indexOf("staging-dispose"),
            );
        assert.equal(s.log.includes("trash"), false);
    });

test("scope invalidation interrupts a duplicate prompt without active uploads", async () => {
    const s = setup({ entries: files, dup: () => true });
    const scope = new AbortController();
    s.deps.scopeSignal = () => scope.signal;
    await assert.rejects(
        run(s, {
            onDuplicate: () => {
                scope.abort();
                return new Promise(() => {});
            },
        }),
        /archive_scope_changed/,
    );
    assert.equal(
        s.log.some((item) => item.startsWith("up:")),
        false,
    );
    assert.deepEqual(s.log.slice(-2), ["staging-dispose", "source-dispose"]);
});

test("renamed duplicate permits source trash only after its saved upload settles", async () => {
    const s = setup({ entries: [files[0]], dup: () => true });
    const gate = deferred();
    const queued = deferred();
    s.deps.enqueueTracked = ({ file, name }) => {
        assert.equal(name, "renamed.txt");
        assert.equal(file.name, name);
        queued.resolve();
        return {
            completion: gate.promise,
            cancel: () => gate.resolve("cancelled"),
        };
    };
    const task = run(s, {
        trashOriginal: true,
        onDuplicate: () => ({ action: "rename", name: "renamed.txt" }),
    });
    await queued.promise;
    assert.equal(s.log.includes("trash"), false);
    assert.equal(s.log.includes("staging-dispose"), false);
    gate.resolve("stored");
    const result = await task;
    assert.equal(result.stored, 1);
    assert.equal(result.sourceTrashed, true);
});

for (const outcome of ["stored", "failed", "cancelled"])
    test(`pending identical upload ${outcome} controls source retention after apply-all skip`, async () => {
        const entries = Array.from({ length: 3 }, (_, id) => ({
            id,
            name: `${id}.txt`,
            size: 1,
            directory: false,
        }));
        const s = setup({ entries });
        const records = new Map([
            ["r", { id: "r", name: "pack.zip", parent: "p" }],
            ["p", { id: "p", type: "folder", parent: null }],
        ]);
        s.deps.getRecord = (id) => records.get(id);
        s.deps.trash = ([id]) => {
            s.log.push("trash");
            records.set(id, { ...records.get(id), trashedAt: 123 });
        };
        const createFolder = s.deps.createFolder;
        s.deps.createFolder = (...args) => {
            const folder = createFolder(...args);
            records.set(folder.id, folder);
            return folder;
        };
        s.deps.findDuplicates = async () => ({
            status: "unique",
            sha256: "same-hash",
            matches: [],
        });
        const gate = deferred();
        const skipped = deferred();
        let queued = 0;
        s.deps.enqueueTracked = ({ name, parentID }) => {
            queued++;
            const record = {
                id: "output",
                name,
                parent: parentID,
                type: "file",
                size: 1,
            };
            records.set(record.id, record);
            return {
                record,
                completion: gate.promise.then((value) => {
                    if (value === "stored")
                        records.set(record.id, {
                            ...record,
                            file_id: "saved-message",
                            hashedSize: 1,
                            sha256: "same-hash",
                        });
                    return value;
                }),
                cancel: () => gate.resolve("cancelled"),
            };
        };
        let prompts = 0;
        const task = run(s, {
            trashOriginal: true,
            onDuplicate: () => {
                prompts++;
                return { action: "skip", applyAll: true };
            },
            onProgress: (event) => {
                if (event.phase === "upload" && event.index === 2)
                    skipped.resolve();
            },
        });
        await skipped.promise;
        assert.equal(queued, 1);
        assert.equal(prompts, 1);
        assert.equal(s.log.includes("trash"), false);
        gate.resolve(outcome);
        const result = await task;
        assert.equal(result.skippedDuplicates, 2);
        assert.equal(result.sourceTrashed, outcome === "stored");
        assert.equal(s.log.includes("trash"), outcome === "stored");
    });

test("the next file is extracted while a full upload window is busy", async () => {
    const entries = Array.from({ length: 6 }, (_, id) => ({
        id,
        name: `${id}.txt`,
        size: 1,
        directory: false,
    }));
    const s = setup({ entries });
    const gates = Array.from({ length: 6 }, deferred);
    let active = 0;
    let maximum = 0;
    let writesAtFirstWait = 0;
    s.deps.enqueueTracked = ({ name }) => {
        const id = Number(name.split(".")[0]);
        active++;
        maximum = Math.max(maximum, active);
        if (id === 3)
            writesAtFirstWait = s.log.filter((i) =>
                i.startsWith("write:"),
            ).length;
        const completion = gates[id].promise.finally(() => active--);
        return { completion, cancel: () => gates[id].resolve("cancelled") };
    };
    const task = run(s, { uploadWindow: 3 });
    for (const gate of gates) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        gate.resolve("stored");
    }
    const result = await task;
    assert.equal(result.stored, 6);
    assert.equal(maximum, 3);
    // file 3 is queued only once a slot frees, yet its bytes were already out
    assert.ok(writesAtFirstWait >= 4);
});
