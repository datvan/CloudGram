import test from "node:test";
import assert from "node:assert/strict";
import { protectedFixture } from "./testing/protectedFixture.js";
import { createMemorySink } from "./testing/memorySink.js";
import { createParityCoder } from "../services/parityWorker.js";
import { createProtectJournal } from "../services/protectJournal.js";
import { createParityCommit } from "../services/parityCommit.js";
import { recoverFile, reconcileRecoverJobs } from "../services/recoverFile.js";

async function setup(m = 1) {
    const f = await protectedFixture({ sizes: [60, 48, 50], m });
    const records = ["a", "b"].map((id) => ({
        ...structuredClone(f.record),
        id,
        name: "file.bin",
        type: "file",
    }));
    const getRecord = (id) => records.find((r) => r.id === id);
    const getSnapshot = () => ({ records });
    const commit = createParityCommit({
        getSnapshot,
        getRecord,
        update: (id, fields) =>
            Object.assign(getRecord(id), structuredClone(fields)),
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
    return { ...f, records, args, journal, commit, getSnapshot, sink };
}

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
        (await recoverFile({ ...f.args, scanOnly: true })).scan.verdict.ok,
        true,
    );
    await assert.rejects(recoverFile(f.args), { code: "NOTHING_TO_DO" });
    f.store.remove(f.record.parity.indexId);
    await assert.rejects(recoverFile(f.args), { code: "INDEX_ONLY" });
    assert.equal(
        f.store.calls.filter((c) => c.op === "uploadDocument").length,
        0,
    );
    assert.deepEqual(f.store.deleted, []);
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
        "confirmed",
    );
    assert.deepEqual(f.store.deleted, []);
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
