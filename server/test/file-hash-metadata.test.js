import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { encryptJson, decryptJson } from "../../src/services/crypto.js";
import { scanLibraryDuplicates } from "../../src/services/duplicateScan.js";

async function harness(initial = { version: 0 }) {
    let state = initial;
    const calls = [];
    const forgotten = [];
    let conflict = null;
    let beforeSave = null;
    let now = 1_000_000;
    let nextTimer = 0;
    const timers = new Map();
    const source = (
        await Promise.all(
            ["treeStore.js", "drive.js"].map((name) =>
                readFile(
                    new URL(`../../src/services/${name}`, import.meta.url),
                    "utf8",
                ),
            ),
        )
    )
        .join("\n")
        .replace(/^import [\s\S]*?;\r?\n/gm, "")
        .replace(/\bexport /g, "");
    class ApiError extends Error {
        constructor(status = 409, code = "version_conflict", retryAfter = 0) {
            super(code);
            this.status = status;
            this.code = code;
            this.retryAfter = retryAfter;
        }
    }
    const api = {
        getTree: async (since = 0) => {
            if (!state.shards || !since) return state;
            return {
                ...state,
                shards: Object.fromEntries(
                    Object.entries(state.shards).filter(
                        ([n]) => state.at[n] > since,
                    ),
                ),
                legacy: undefined,
            };
        },
        putTreeShards: async (body) => {
            calls.push(body);
            if (beforeSave) await beforeSave();
            if (conflict) {
                const run = conflict;
                conflict = null;
                run();
                throw new ApiError();
            }
            if (body.baseVersion !== state.version) throw new ApiError();
            const version = state.version + 1;
            state = {
                version,
                count: body.count,
                shards: { ...state.shards, ...body.shards },
                at: { ...state.at },
            };
            for (const n of Object.keys(body.shards)) state.at[n] = version;
            if (!body.dropLegacy && initial.ct) state.legacy = initial;
            return { version };
        },
    };
    const context = vm.createContext({
        api,
        ApiError,
        uuid4: () => "new",
        diag() {},
        DIAG_LOG: false,
        treeStats() {},
        setThumbKey() {},
        forgetThumbs(refs) {
            forgotten.push(...refs);
        },
        stopThumbMigration() {},
        swallow: () => () => {},
        Date: class extends Date {
            static now() {
                return now;
            }
        },
        setTimeout: (fn, ms) => {
            if (ms === 150) return setTimeout(fn, 0);
            const id = ++nextTimer;
            timers.set(id, { fn, at: now + ms });
            return id;
        },
        clearTimeout: (id) => timers.delete(id),
        encryptJson,
        decryptJson,
    });
    const drive = vm.runInContext(
        `${source}\n;({shardOf, groupByShard, saveShards, openDrive, closeDrive, batch, subscribe, getSnapshot, createFile, linkFile, rename, move, update, flush, getRecord, isSaved, removeRecords, refresh, wasDeleted})`,
        context,
    );
    return {
        drive,
        calls,
        forgotten,
        ApiError,
        timers,
        async advance(ms) {
            now += ms;
            for (const [id, timer] of timers) {
                if (timer.at <= now) {
                    timers.delete(id);
                    timer.fn();
                }
            }
            await new Promise((resolve) => setImmediate(resolve));
        },
        get state() {
            return state;
        },
        conflict(run) {
            conflict = () => {
                state = run(state);
            };
        },
        beforeSave(run) {
            beforeSave = run;
        },
    };
}

const hash = "a".repeat(64);
const makeKey = () =>
    webcrypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
    ]);

test("metadata validates as a pair and legacy records remain valid", async () => {
    const h = await harness();
    await h.drive.openDrive(await makeKey());
    const legacy = h.drive.createFile({ id: "legacy", name: "old", size: 1 });
    assert.equal(legacy.sha256, undefined);
    for (const metadata of [
        { sha256: hash },
        { hashedSize: 1 },
        { sha256: "A".repeat(64), hashedSize: 1 },
        { sha256: "a".repeat(63), hashedSize: 1 },
        { sha256: hash, hashedSize: -1 },
        { sha256: hash, hashedSize: 1.5 },
        { sha256: hash, hashedSize: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
        assert.throws(
            () => h.drive.createFile({ id: "invalid", ...metadata }),
            /Invalid file hash metadata/,
        );
        assert.throws(
            () => h.drive.update("legacy", metadata),
            /Invalid file hash metadata/,
        );
    }
    assert.throws(
        () => h.drive.linkFile({ sha256: hash }, null, "bad"),
        /Invalid file hash metadata/,
    );
    h.drive.closeDrive();
});

test("encrypted shard round trip, rename, move, copy, mutation and delete", async () => {
    const h = await harness();
    const key = await makeKey();
    await h.drive.openDrive(key);
    h.drive.createFile({
        id: "file",
        name: "one",
        size: 0,
        sha256: hash,
        hashedSize: 0,
    });
    h.drive.createFile({ id: "legacy", name: "old", size: 2 });
    h.drive.rename("file", "two");
    h.drive.move(["file"], "folder");
    h.drive.linkFile(h.drive.getRecord("file"), null, "copy");
    await h.drive.flush();
    assert.equal(JSON.stringify(h.calls).includes(hash), false);
    h.drive.closeDrive();
    await h.drive.openDrive(key);
    assert.equal(h.drive.getRecord("file").sha256, hash);
    assert.equal(h.drive.getRecord("file").hashedSize, 0);
    assert.equal(h.drive.getRecord("new").sha256, hash);
    assert.equal(h.drive.getRecord("legacy").sha256, undefined);
    h.drive.update("file", { file_id: 3 }, { preserveContentHash: true });
    assert.equal(h.drive.getRecord("file").sha256, hash);
    h.drive.update("file", { file_id: 4 });
    assert.equal(h.drive.getRecord("file").sha256, undefined);
    assert.equal(h.drive.getRecord("file").hashedSize, undefined);
    h.drive.update("file", { file_id: 5, sha256: hash, hashedSize: 8 });
    assert.equal(h.drive.getRecord("file").hashedSize, 8);
    h.drive.update("file", { size: 8 });
    assert.equal(h.drive.getRecord("file").sha256, undefined);
    await h.drive.removeRecords(["new"]);
    assert.equal(h.drive.getRecord("new"), undefined);
    await h.drive.flush();
    h.drive.closeDrive();
    await h.drive.openDrive(key);
    assert.equal(h.drive.getRecord("file").sha256, undefined);
    assert.equal(h.drive.getRecord("new"), undefined);
    h.drive.closeDrive();
});

test("library scan persists encrypted hashes and reuses them after reopening drive", async () => {
    const h = await harness();
    const key = await makeKey();
    await h.drive.openDrive(key);
    for (const id of ["a", "b"]) {
        h.drive.createFile({ id, name: id, size: 3 });
        h.drive.update(id, { file_id: id });
    }
    const modifiedAt = h.drive.getRecord("a").modifiedAt;
    const scope = {};
    let reads = 0;
    const options = {
        getSnapshot: h.drive.getSnapshot,
        getScope: () => scope,
        update: h.drive.update,
        flush: h.drive.flush,
        hash: async () => hash,
        fetchFile: async () => {
            reads++;
            return { blob: new Blob(["abc"]), dispose: async () => {} };
        },
    };
    try {
        const first = await scanLibraryDuplicates(options);
        assert.equal(first.status, "complete");
        assert.equal(first.isCurrent(), true);
        assert.equal(reads, 2);
        assert.equal(h.drive.getRecord("a").modifiedAt, modifiedAt);
        assert.equal(JSON.stringify(h.calls).includes(hash), false);
        h.drive.closeDrive();
        await h.drive.openDrive(key);
        assert.equal(h.drive.getRecord("a").sha256, hash);
        assert.equal(h.drive.getRecord("a").hashedSize, 3);
        const second = await scanLibraryDuplicates(options);
        assert.equal(second.status, "complete");
        assert.equal(second.groups.length, 1);
        assert.equal(reads, 2);
        h.drive.update("a", { file_id: "replacement" });
        await scanLibraryDuplicates(options);
        assert.equal(reads, 3);
    } finally {
        h.drive.closeDrive();
    }
});
