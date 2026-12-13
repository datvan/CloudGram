import test from "node:test";
import assert from "node:assert/strict";
import { protectedFixture } from "./testing/protectedFixture.js";
import { createMemorySink } from "./testing/memorySink.js";
import { createParityCoder } from "../services/parityWorker.js";
import { createProtectJournal } from "../services/protectJournal.js";
import { createParityCommit } from "../services/parityCommit.js";
import { recoverFile, reconcileRecoverJobs } from "../services/recoverFile.js";
import { pieceName } from "./splitPlan.js";

async function setup(m = 1, sizes = [60, 48, 50], enc = false) {
    const f = await protectedFixture({ sizes, m, enc });
    const records = ["a", "b"].map((id) => ({
        ...structuredClone(f.record),
        id,
        name: "file.bin",
        type: "file",
    }));
    const getRecord = (id) => records.find((r) => r.id === id);
    const getSnapshot = () => ({ records });
    let failUpdate = false;
    const commit = createParityCommit({
        getSnapshot,
        getRecord,
        update: (id, fields) => {
            if (id === "b" && failUpdate) throw new Error("update failed");
            return Object.assign(getRecord(id), structuredClone(fields));
        },
    });
    const rows = new Map();
    const journal = createProtectJournal({
        owner: "test",
        key: f.key,
        store: {
            get: async (owner, id) => rows.get(`${owner}:${id}`),
            list: async () => [...rows.values()],
            compareAndSet: async (owner, id, expected, row) => {
                const k = `${owner}:${id}`;
                if ((rows.get(k)?.revision ?? null) !== expected) return false;
                rows.set(k, row);
                return true;
            },
        },
    });
    const sink = createMemorySink();
    const args = {
        recordId: "a",
        getRecord,
        store: f.store,
        coder: createParityCoder({ inline: true }),
        openSink: sink.open,
        estimateFreeBytes: async () => Infinity,
        journal,
        commit,
        key: f.key,
    };
    return {
        ...f,
        records,
        args,
        journal,
        commit,
        getSnapshot,
        sink,
        setFailUpdate: (value) => {
            failUpdate = value;
        },
    };
}

test("missing data uses a private name for encrypted records", async () => {
    for (const mode of ["part", "record", "plain"]) {
        const f = await setup(1, [60, 48, 50], mode === "part");
        if (mode === "record") f.records[0].enc = { v: 1 };
        f.store.remove(f.records[0].parts[0].id);
        await recoverFile(f.args);
        const upload = f.store.calls.find(
            (call) => call.op === "uploadDocument",
        );
        if (mode === "plain") {
            assert.equal(upload.args.name, pieceName(f.records[0].name, 0));
        } else {
            assert.match(upload.args.name, /^cg-[0-9a-f]{16}\.bin$/);
            assert.ok(!upload.args.name.includes(f.records[0].name));
        }
    }
});

test("recover missing data and linked copy; preserve bytes and old id", async () => {
    const f = await setup();
    const old = f.records[0].parts[0].id,
        bytes = f.bytesOf(old);
    f.store.remove(old);
    const result = await recoverFile(f.args);
    const id = f.records[0].parts[0].id;
    assert.deepEqual(f.bytesOf(id), bytes);
    assert.equal(f.records[1].parts[0].id, id);
    assert.ok(f.records[0].parity.retired.includes(old));
    assert.equal(
        (await recoverFile({ ...f.args, scanOnly: true })).scan.verdict.ok,
        true,
    );
    assert.deepEqual(result.recordIds, ["a", "b"]);
    assert.deepEqual(f.store.deleted, []);
});
test("old index localizes subsequent damage after a swap", async () => {
    const part = 524288;
    const f = await setup(1, [part * 2 + 10, part * 2 + 10, part * 2 + 10]);
    f.store.remove(f.records[0].parts[0].id);
    await recoverFile(f.args);
    f.store.flipByte(f.records[0].parts[0].id, 1);
    f.store.flipByte(f.records[0].parts[1].id, part + 1);
    await recoverFile(f.args);
    assert.equal(
        (await recoverFile({ ...f.args, scanOnly: true })).scan.verdict.ok,
        true,
    );
});
test("missing short shard is zero padded beyond its size", async () => {
    const part = 524288;
    const f = await setup(1, [part, part * 4, part * 4]);
    const short = f.records[0].parts[0].id;
    const long = f.records[0].parts[1].id;
    const shortBytes = f.bytesOf(short),
        longBytes = f.bytesOf(long);
    f.store.remove(short);
    f.store.flipByte(long, part * 3 + 1);
    await recoverFile(f.args);
    assert.deepEqual(f.bytesOf(f.records[0].parts[0].id), shortBytes);
    assert.deepEqual(f.bytesOf(f.records[0].parts[1].id), longBytes);
});
test("partial recovery remains available for reconciliation", async () => {
    const f = await setup();
    f.store.remove(f.record.parts[0].id);
    f.setFailUpdate(true);
    await assert.rejects(recoverFile(f.args), {
        code: "COMMIT_FAILED",
        cause: "PARTIAL",
    });
    assert.equal(
        (await f.journal.listOpen())[0].state,
        "committed-unconfirmed",
    );
    f.setFailUpdate(false);
    await reconcileRecoverJobs({
        journal: f.journal,
        getSnapshot: f.getSnapshot,
        commit: f.commit,
    });
    await reconcileRecoverJobs({
        journal: f.journal,
        getSnapshot: f.getSnapshot,
        commit: f.commit,
    });
    assert.equal(f.records[1].parts[0].id, f.records[0].parts[0].id);
    assert.deepEqual(await f.journal.listOpen(), []);
    assert.deepEqual(f.store.deleted, []);
});
test("partial recovery reconciles a partly shared unprotected record", async () => {
    const f = await setup();
    delete f.records[1].parity;
    f.records[1].parts[1].id = 999;
    f.store.remove(f.record.parts[0].id);
    f.setFailUpdate(true);
    await assert.rejects(recoverFile(f.args), {
        code: "COMMIT_FAILED",
        cause: "PARTIAL",
    });
    f.setFailUpdate(false);
    const result = await reconcileRecoverJobs({
        journal: f.journal,
        getSnapshot: f.getSnapshot,
        commit: f.commit,
    });
    assert.notEqual(result[0].state, "conflict");
    assert.equal(f.records[1].parts[0].id, f.records[0].parts[0].id);
});
test("recover parity and two damaged shards", async () => {
    for (const m of [1, 2]) {
        const f = await setup(m);
        const ids =
            m === 1
                ? [f.record.parity.parts[0].id]
                : [f.record.parts[0].id, f.record.parts[1].id];
        for (const id of ids) f.store.remove(id);
        await recoverFile(f.args);
        assert.equal(
            (await recoverFile({ ...f.args, scanOnly: true })).scan.verdict.ok,
            true,
        );
        assert.deepEqual(f.store.deleted, []);
    }
});
test("scan only, nothing to do, missing index only", async () => {
    const f = await setup();
    assert.equal(
        (await recoverFile({ ...f.args, scanOnly: true })).scan.indexMissing,
        false,
    );
    assert.equal(
        (await recoverFile({ ...f.args, scanOnly: true })).scan.verdict.ok,
        true,
    );
    await assert.rejects(recoverFile(f.args), { code: "NOTHING_TO_DO" });
    f.store.remove(f.record.parity.indexId);
    assert.equal(
        (await recoverFile({ ...f.args, scanOnly: true })).scan.indexMissing,
        true,
    );
    await recoverFile(f.args);
    assert.equal(
        f.store.calls.filter((c) => c.op === "uploadDocument").length,
        1,
    );
    assert.deepEqual(f.store.deleted, []);
});
test("missing or corrupt index alone is replaced without changing shards", async () => {
    for (const corrupt of [false, true]) {
        const f = await setup();
        const old = f.records[0].parity.indexId;
        const ids = [...f.records[0].parts, ...f.records[0].parity.parts].map(
            (p) => p.id,
        );
        if (corrupt) f.store.flipByte(old, 0);
        else f.store.remove(old);
        const scan = (await recoverFile({ ...f.args, scanOnly: true })).scan;
        assert.equal(scan.verdict.ok, true);
        assert.equal(scan.indexMissing, true);
        await recoverFile(f.args);
        const record = f.records[0];
        assert.notEqual(record.parity.indexId, old);
        assert.ok(record.parity.retired.includes(old));
        assert.deepEqual(
            [...record.parts, ...record.parity.parts].map((p) => p.id),
            ids,
        );
        const upload = f.store.calls.find((c) => c.op === "uploadDocument");
        assert.equal(
            upload.args.name,
            `cloudgram-recovery-index-v1-${record.parity.uuid}.bin`,
        );
        assert.equal(upload.args.caption, `cgrindex1 ${record.parity.uuid}`);
        assert.deepEqual(f.store.deleted, []);
        await assert.rejects(recoverFile(f.args), { code: "NOTHING_TO_DO" });
    }
});
test("unverified healthy-looking shards do not report nothing to do", async () => {
    const f = await setup();
    f.store.remove(f.record.parity.indexId);
    delete f.records[0].parts[0].partsHash;
    await assert.rejects(recoverFile(f.args), { code: "UNVERIFIED" });
});
test("missing index and data creates a new index", async () => {
    const f = await setup();
    const old = f.record.parity.indexId;
    f.store.remove(old);
    f.store.remove(f.record.parts[0].id);
    const result = await recoverFile(f.args);
    assert.equal(result.indexRebuilt, true);
    assert.notEqual(f.records[0].parity.indexId, old);
    assert.ok(f.records[0].parity.retired.includes(old));
    assert.deepEqual(f.store.deleted, []);
});
test("metadata mismatch leaves linked record untouched and confirms recovery", async () => {
    const f = await setup();
    f.records[1].parts[0].enc = "different";
    const before = structuredClone(f.records[1]);
    f.store.remove(f.record.parts[0].id);
    f.store.remove(f.record.parity.indexId);
    const result = await recoverFile(f.args);
    assert.deepEqual(result.recordIds, ["a"]);
    assert.deepEqual(f.records[1], before);
    const job = (await f.journal.listOpen())[0];
    assert.ok(job.swaps.every((swap) => !swap.fileIds.includes("b")));
    assert.equal(
        (
            await reconcileRecoverJobs({
                journal: f.journal,
                getSnapshot: f.getSnapshot,
                commit: f.commit,
            })
        )[0].state,
        "confirmed",
    );
});
test("unrecoverable and upload mismatch leave records intact", async () => {
    for (const mismatch of [false, true]) {
        const f = await setup();
        f.store.remove(f.record.parts[0].id);
        if (!mismatch) f.store.remove(f.record.parts[1].id);
        else {
            const upload = f.store.uploadDocument;
            f.store.uploadDocument = async (args) => ({
                ...(await upload(args)),
                partsHash: "bad",
            });
        }
        await assert.rejects(recoverFile(f.args), {
            code: mismatch ? "UPLOAD_MISMATCH" : "UNRECOVERABLE",
        });
        assert.equal(f.records[0].parts[0].id, f.record.parts[0].id);
        assert.deepEqual(f.store.deleted, []);
    }
});
test("changed record rejects commit and retains uploaded document", async () => {
    const f = await setup();
    f.store.remove(f.record.parts[0].id);
    const upload = f.store.uploadDocument;
    f.store.uploadDocument = async (args) => {
        const result = await upload(args);
        f.records[0].parts[1].id = 999;
        return result;
    };
    await assert.rejects(recoverFile(f.args), { code: "COMMIT_FAILED" });
    const job = (await f.journal.listOpen())[0];
    assert.ok(f.bytesOf(job.sent[0].id));
    assert.deepEqual(f.store.deleted, []);
});
test("crash after upload leaves started job and record intact", async () => {
    const f = await setup();
    f.store.remove(f.record.parts[0].id);
    f.store.crashAfter("uploadDocument", 1);
    await assert.rejects(recoverFile(f.args), { name: "CrashError" });
    assert.equal((await f.journal.listOpen())[0].state, "started");
    assert.equal(f.records[0].parts[0].id, f.record.parts[0].id);
    assert.deepEqual(f.store.deleted, []);
});
test("reconcile crash between commit and journal update", async () => {
    const f = await setup();
    f.store.remove(f.record.parts[0].id);
    const interrupted = {
        ...f.journal,
        markCommitted: async () => {
            throw new Error("crash");
        },
    };
    await assert.rejects(
        recoverFile({ ...f.args, journal: interrupted }),
        /crash/,
    );
    assert.equal((await f.journal.listOpen())[0].state, "started");
    assert.equal(
        (
            await reconcileRecoverJobs({
                journal: f.journal,
                getSnapshot: f.getSnapshot,
                commit: f.commit,
            })
        )[0].state,
        "committed",
    );
    assert.equal(
        (await f.journal.listOpen())[0].state,
        "committed-unconfirmed",
    );
    assert.equal(
        (
            await reconcileRecoverJobs({
                journal: f.journal,
                getSnapshot: f.getSnapshot,
                commit: f.commit,
            })
        )[0].state,
        "confirmed",
    );
    assert.deepEqual(f.store.deleted, []);
});
test("reconcile discovers a linked record eligible only during commit", async () => {
    for (const revert of [false, true]) {
        const f = await setup();
        f.records.forEach((r) => { r.file_id = r.parts[0].id; });
        const original = structuredClone(f.records[1]);
        f.records[1].parts[0].enc = "different";
        f.store.remove(f.record.parts[0].id);
        const upload = f.store.uploadDocument;
        f.store.uploadDocument = async (args) => {
            const result = await upload(args);
            f.records[1].parts[0].enc = original.parts[0].enc;
            return result;
        };
        await assert.rejects(
            recoverFile({
                ...f.args,
                journal: {
                    ...f.journal,
                    markCommitted: async () => {
                        throw new Error("crash");
                    },
                },
            }),
            /crash/,
        );
        const job = (await f.journal.listOpen())[0];
        assert.ok(!job.plannedShards[0].fileIds.includes("b"));
        assert.equal(f.records[1].parts[0].id, f.records[0].parts[0].id);
        if (revert) Object.assign(f.records[1], original);
        const args = {
            journal: f.journal,
            getSnapshot: f.getSnapshot,
            commit: f.commit,
        };
        assert.equal((await reconcileRecoverJobs(args))[0].state, "committed");
        assert.ok(
            (await f.journal.listOpen())[0].swaps[0].fileIds.includes("b"),
        );
        assert.ok((await f.journal.listOpen())[0].swaps[0].fileIdRecords.includes("b"));
        if (revert) {
            assert.equal(
                (await reconcileRecoverJobs(args))[0].state,
                "reapplied",
            );
            assert.equal(f.records[1].parts[0].id, f.records[0].parts[0].id);
            assert.equal(f.records[1].file_id, f.records[0].file_id);
        }
        assert.equal((await reconcileRecoverJobs(args))[0].state, "confirmed");
    }
});
test("reconcile confirms committed job and abort cleans sinks", async () => {
    const f = await setup();
    f.store.remove(f.record.parts[0].id);
    await recoverFile(f.args);
    assert.equal(
        (
            await reconcileRecoverJobs({
                journal: f.journal,
                getSnapshot: f.getSnapshot,
                commit: f.commit,
            })
        )[0].state,
        "confirmed",
    );
    const g = await setup();
    g.store.remove(g.record.parts[0].id);
    const controller = new AbortController();
    await assert.rejects(
        recoverFile({
            ...g.args,
            signal: controller.signal,
            onProgress: (v) => {
                if (v > 0.3) controller.abort();
            },
        }),
        { name: "AbortError" },
    );
    assert.equal(g.sink.list().length, 0);
    assert.deepEqual(f.store.deleted, []);
    assert.deepEqual(g.store.deleted, []);
});

test("reapply waits for another reconciliation before confirmation", async () => {
    const f = await setup();
    f.store.remove(f.record.parts[0].id);
    f.setFailUpdate(true);
    await assert.rejects(recoverFile(f.args));
    f.setFailUpdate(false);
    const args = {
        journal: f.journal,
        getSnapshot: f.getSnapshot,
        commit: f.commit,
    };
    assert.equal((await reconcileRecoverJobs(args))[0].state, "reapplied");
    assert.equal(
        (await f.journal.listOpen())[0].state,
        "committed-unconfirmed",
    );
    assert.equal((await reconcileRecoverJobs(args))[0].state, "confirmed");
    assert.deepEqual(await f.journal.listOpen(), []);
});

test("swaps without metadata reapply to named record and confirm", async () => {
    const f = await setup();
    const oldId = f.records[0].parts[0].id;
    await f.journal.startJob({
        jobId: "legacy",
        fileId: "a",
        kind: "recover",
        uuid: "old",
        k: 3,
        m: 1,
        plannedShards: [],
    });
    await f.journal.markSent("legacy", {
        kind: "data",
        ordinal: 0,
        id: 9999,
        size: 60,
    });
    await f.journal.markCommitted("legacy", {
        startedParts: f.records[0].parts.map(({ id, size }) => ({ id, size })),
        swaps: [{ kind: "data", oldId, newId: 9999, fileIds: ["a"] }],
    });
    const args = {
        journal: f.journal,
        getSnapshot: f.getSnapshot,
        commit: f.commit,
    };
    assert.equal((await reconcileRecoverJobs(args))[0].state, "reapplied");
    assert.equal((await reconcileRecoverJobs(args))[0].state, "confirmed");
});

test("recovery conflicts become orphans", async () => {
    for (const mode of ["conflict", "noop"]) {
        const f = await setup();
        const oldId = f.records[0].parts[0].id;
        await f.journal.startJob({
            jobId: mode,
            fileId: "a",
            kind: "recover",
            uuid: "u",
            k: 3,
            m: 1,
            plannedShards: [],
        });
        await f.journal.markSent(mode, {
            kind: "data",
            ordinal: 0,
            id: 9999,
            size: 60,
        });
        await f.journal.markCommitted(mode, {
            startedParts: f.records[0].parts.map(({ id, size }) => ({
                id,
                size,
            })),
            swaps: [
                {
                    kind: "data",
                    oldId,
                    newId: 9999,
                    size: f.records[0].parts[0].size,
                    enc: f.records[0].parts[0].enc,
                    partsHash: f.records[0].parts[0].partsHash,
                    fileIds: ["a"],
                },
            ],
        });
        if (mode === "conflict") f.records[0].parts[0].id = 8888;
        else f.records[0].parts[0].enc = "changed";
        const result = await reconcileRecoverJobs({
            journal: f.journal,
            getSnapshot: f.getSnapshot,
            commit: f.commit,
        });
        assert.equal(result[0].state, "abandoned-conflict");
        assert.deepEqual(
            await f.journal.listOrphans({ snapshot: f.getSnapshot() }),
            [9999],
        );
        assert.deepEqual(f.store.deleted, []);
    }
});

test("abandoned recovery reports uploads referenced by another live record", async () => {
    const f = await setup();
    const oldId = f.records[0].parts[0].id;
    await f.journal.startJob({
        jobId: "referenced",
        fileId: "a",
        kind: "recover",
        uuid: "u",
        k: 3,
        m: 1,
        plannedShards: [],
    });
    await f.journal.markSent("referenced", {
        kind: "data",
        ordinal: 0,
        id: 9999,
        size: 60,
    });
    await f.journal.markCommitted("referenced", {
        startedParts: f.records[0].parts.map(({ id, size }) => ({ id, size })),
        swaps: [{ kind: "data", oldId, newId: 9999, fileIds: ["a"] }],
    });
    f.records[0].parts[0].id = 8888;
    f.records.push({ id: "other", type: "file", trashedAt: 1, file_id: 9999 });
    const [result] = await reconcileRecoverJobs({
        journal: f.journal,
        getSnapshot: f.getSnapshot,
        commit: f.commit,
    });
    assert.equal(result.state, "abandoned-conflict");
    assert.equal(result.referenced, true);
});
