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

function setup({ entries, outcomes = [], scopes, dup } = {}) {
    const log = [];
    const folders = [];
    const staged = new Set();
    let scopeCalls = 0;
    const scopeA = {};
    const deps = {
        fetchSource: async () => ({
            blob: new Blob(["zip"]),
            dispose: async () => log.push("source-dispose"),
        }),
        createReader: () => ({
            list: async () => entries,
            extract: (id) => `stream:${id}`,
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
        siblings: () => [{ name: "pack" }],
        findDuplicates: async (file) => ({
            status: dup?.(file) ? "confirmed" : "unique",
            sha256: await file.text(),
            matches: dup?.(file) ? [{ name: "old.txt" }] : [],
        }),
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
        getSnapshot: () => ({ records: [] }),
        createFolder() {},
        uploadScope() {},
        enqueueTrackedUpload() {},
        fetchArchiveSource() {},
        createArchiveStaging() {},
        createZipReader() {},
    });
    const api = vm.runInContext(
        `${plan}\n${code}\n;({extractArchive, archiveFolderName})`,
        context,
    );
    return api.extractArchive(
        { id: "r", name: "pack.zip", parent: "p" },
        { deps: s.deps, ...args },
    );
};

const files = [
    { id: 0, name: "d/a.txt", size: 1, directory: false },
    { id: 1, name: "b.txt", size: 1, directory: false },
];

test("uploads each file before removing its staging and builds the tree", async () => {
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
        "remove:0",
        "write:1",
        "up:b.txt:f0",
        "remove:1",
    ]);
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
    assert.equal(s.log.filter((l) => l.startsWith("write")).length, 1);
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
    assert.deepEqual(empty.log.slice(-1), ["source-dispose"]);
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
    assert.deepEqual(s.log.slice(-2), ["staging-dispose", "source-dispose"]);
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
