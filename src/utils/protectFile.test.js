import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createMemoryDocumentStore } from "./testing/memoryDocumentStore.js";
import { createMemorySink } from "./testing/memorySink.js";
import { createParityCoder } from "../services/parityWorker.js";
import { createProtectJournal } from "../services/protectJournal.js";
import { createParityCommit } from "../services/parityCommit.js";
import { decodeIndex } from "../services/recoveryIndex.js";
import { scanShards } from "../services/scanShards.js";
import { isRecoveryDocument, validateParity } from "./recoveryIds.js";

const service = new URL("../services/", import.meta.url);
const passSource = (await readFile(new URL("protectPass.js", service), "utf8"))
    .replace(
        'import { PARITY, SLICE_INTEGRITY } from "../config/features.js";',
        "const PARITY = true, SLICE_INTEGRITY = true;",
    )
    .replaceAll(
        /from "(\.\.\/utils\/[^"]+|\.\/[^"]+)"/g,
        (_, path) => `from "${new URL(path, service).href}"`,
    );
const passUrl = `data:text/javascript,${encodeURIComponent(passSource)}`;
const source = (await readFile(new URL("protectFile.js", service), "utf8"))
    .replace('"./protectPass.js"', `"${passUrl}"`)
    .replaceAll(
        /from "(\.\.\/utils\/[^"]+|\.\/[^"]+)"/g,
        (_, path) => `from "${new URL(path, service).href}"`,
    );
const { protectFile, reconcileProtectJobs } = await import(
    `data:text/javascript,${encodeURIComponent(source)}`
);

function memoryStore() {
    const rows = new Map();
    const id = (owner, job) => JSON.stringify([owner, job]);
    return {
        get: async (owner, job) => structuredClone(rows.get(id(owner, job))),
        list: async () => structuredClone([...rows.values()]),
        compareAndSet: async (owner, job, revision, row) => {
            const key = id(owner, job);
            if ((rows.get(key)?.revision ?? null) !== revision) return false;
            rows.set(key, structuredClone(row));
            return true;
        },
    };
}
async function fixture(t, m = 1) {
    const store = createMemoryDocumentStore();
    t.after(() => assert.deepEqual(store.deleted, []));
    const parts = [11, 8, 5].map((size, i) => ({
        id: store.seed(new Uint8Array(size).fill(i + 1)),
        size,
    }));
    const records = [
        { id: "file", type: "file", parts, updatedAt: 1 },
        { id: "copy", type: "file", parts: structuredClone(parts) },
    ];
    const getSnapshot = () => ({ records });
    const getRecord = (id) => records.find((r) => r.id === id);
    let failUpdate = false;
    const update = (id, changes) => {
        if (id === "copy" && failUpdate) throw new Error("update failed");
        Object.assign(getRecord(id), changes);
        return true;
    };
    const key = await crypto.subtle.generateKey(
        { name: "AES-GCM", length: 256 },
        true,
        ["encrypt", "decrypt"],
    );
    const journal = createProtectJournal({
        owner: "alice",
        key,
        store: memoryStore(),
    });
    const commit = createParityCommit({ getSnapshot, getRecord, update });
    const sink = createMemorySink();
    const args = {
        recordId: "file",
        getRecord,
        getSnapshot,
        update,
        store,
        journal,
        commit,
        key,
        m,
        coder: createParityCoder({ inline: true }),
        openSink: sink.open,
        estimateFreeBytes: async () => Infinity,
    };
    return {
        args,
        records,
        store,
        journal,
        commit,
        sink,
        getSnapshot,
        key,
        setFailUpdate: (value) => {
            failUpdate = value;
        },
    };
}

for (const m of [1, 2])
    test(`protect and scan ${m} parity shards`, async (t) => {
        const f = await fixture(t, m);
        const { parity, recordIds } = await protectFile(f.args);
        assert.equal(validateParity(parity).ok, true);
        assert.deepEqual(recordIds, ["file", "copy"]);
        assert.deepEqual(f.records[1].parity, parity);
        assert.ok(
            f.records.every((r) =>
                r.parts.every((p) => p.hashSource === "readback"),
            ),
        );
        const docs = await f.store.getDocuments([
            ...parity.parts.map((p) => p.id),
            parity.indexId,
        ]);
        assert.deepEqual(
            docs.map((d) => isRecoveryDocument(d.name, d.caption)),
            [...Array(m).fill("parity"), "index"],
        );
        const index = await decodeIndex(f.store.bytesOf(parity.indexId), f.key);
        assert.equal(
            (await scanShards({ record: f.records[0], store: f.store, index }))
                .verdict.ok,
            true,
        );
        const [job] = await f.journal.listOpen();
        assert.equal(job.state, "committed-unconfirmed");
        assert.deepEqual(
            job.startedParts,
            f.records[0].parts.map(({ id, size }) => ({ id, size })),
        );
        assert.equal(f.sink.list().length, 0);
        assert.equal(
            (
                await reconcileProtectJobs({
                    journal: f.journal,
                    getSnapshot: f.getSnapshot,
                    commit: f.commit,
                })
            )[0].state,
            "confirmed",
        );
    });

test("changed record leaves uploaded messages as orphans", async (t) => {
    const f = await fixture(t);
    const upload = f.store.uploadDocument;
    f.store.uploadDocument = async (...args) => {
        const result = await upload(...args);
        f.records[0].parts[0].size++;
        return result;
    };
    await assert.rejects(protectFile(f.args), {
        code: "COMMIT_FAILED",
        cause: "CHANGED",
    });
    const [job] = await f.journal.listOpen();
    assert.equal(job.state, "abandoned");
    assert.equal((await f.journal.listOrphans({ snapshot: f.getSnapshot() })).length, 2);
    assert.equal(f.sink.list().length, 0);
});

test("upload mismatch and maybeSent abandon", async (t) => {
    for (const mode of ["mismatch", "maybeSent"]) {
        const f = await fixture(t);
        const upload = f.store.uploadDocument;
        f.store.uploadDocument = async (...args) => {
            if (mode === "maybeSent")
                throw Object.assign(new Error("unknown send"), {
                    maybeSent: true,
                });
            return { ...(await upload(...args)), partsHash: "bad" };
        };
        await assert.rejects(
            protectFile(f.args),
            mode === "mismatch" ? { code: "UPLOAD_MISMATCH" } : /unknown send/,
        );
        assert.equal((await f.journal.listOpen())[0].state, "abandoned");
        assert.equal(f.records[0].parity, undefined);
        assert.equal(f.sink.list().length, 0);
    }
});

test("crash during upload retains started journal and releases sinks", async (t) => {
    const f = await fixture(t, 2);
    f.store.crashAfter("uploadDocument", 2);
    await assert.rejects(protectFile(f.args), { name: "CrashError" });
    const [job] = await f.journal.listOpen();
    assert.equal(job.state, "started");
    assert.equal(job.sent.length, 1);
    assert.equal(f.records[0].parity, undefined);
    assert.equal(f.sink.list().length, 0);
});

test("reconcile committed crash and reapply lost parity", async (t) => {
    const f = await fixture(t);
    const mark = f.journal.markCommitted;
    f.journal.markCommitted = async () => {
        throw new Error("crash");
    };
    await assert.rejects(protectFile(f.args), /crash/);
    f.journal.markCommitted = mark;
    assert.equal(
        (
            await reconcileProtectJobs({
                journal: f.journal,
                getSnapshot: f.getSnapshot,
                commit: f.commit,
            })
        )[0].state,
        "committed",
    );
    delete f.records[0].parity;
    delete f.records[1].parity;
    assert.equal(
        (
            await reconcileProtectJobs({
                journal: f.journal,
                getSnapshot: f.getSnapshot,
                commit: f.commit,
            })
        )[0].state,
        "reapplied",
    );
    assert.equal(
        (
            await reconcileProtectJobs({
                journal: f.journal,
                getSnapshot: f.getSnapshot,
                commit: f.commit,
            })
        )[0].state,
        "confirmed",
    );
});
test("reconcile restores parity on a single stale link and confirms", async (t) => {
    const f = await fixture(t);
    await protectFile(f.args);
    delete f.records[1].parity;
    const result = await reconcileProtectJobs({
        journal: f.journal,
        getSnapshot: f.getSnapshot,
        commit: f.commit,
    });
    assert.equal(f.records[1].parity.uuid, f.records[0].parity.uuid);
    assert.equal(result[0].state, "reapplied");
    assert.equal(
        (
            await reconcileProtectJobs({
                journal: f.journal,
                getSnapshot: f.getSnapshot,
                commit: f.commit,
            })
        )[0].state,
        "confirmed",
    );
});

test("abort after upload abandons and releases", async (t) => {
    const f = await fixture(t);
    const controller = new AbortController();
    const upload = f.store.uploadDocument;
    f.store.uploadDocument = async (...args) => {
        const result = await upload(...args);
        controller.abort();
        return result;
    };
    await assert.rejects(
        protectFile({ ...f.args, signal: controller.signal }),
        { name: "AbortError" },
    );
    assert.equal((await f.journal.listOpen())[0].state, "abandoned");
    assert.equal(f.sink.list().length, 0);
});

test("verification failure and partial commit retain messages", async (t) => {
    for (const mode of ["verify", "partial"]) {
        const f = await fixture(t);
        if (mode === "verify") {
            const getDocuments = f.store.getDocuments;
            let calls = 0;
            f.store.getDocuments = async (ids) =>
                ++calls === 2 ? ids.map(() => null) : getDocuments(ids);
        } else {
            f.setFailUpdate(true);
        }
        await assert.rejects(protectFile(f.args), (error) =>
            mode === "verify"
                ? error.code === "VERIFY_FAILED"
                : error.code === "COMMIT_FAILED" &&
                  error.cause === "PARTIAL" &&
                  error.written[0] === "file",
        );
        assert.equal(
            (await f.journal.listOpen())[0].state,
            mode === "partial" ? "committed-unconfirmed" : "abandoned",
        );
        if (mode === "verify")
            assert.ok((await f.journal.listOrphans({ snapshot: f.getSnapshot() })).length > 0);
        else {
            f.setFailUpdate(false);
            const result = await reconcileProtectJobs({
                journal: f.journal,
                getSnapshot: f.getSnapshot,
                commit: f.commit,
            });
            assert.equal(result[0].state, "reapplied");
            assert.equal(f.records[1].parity.uuid, f.records[0].parity.uuid);
        }
        assert.equal(f.sink.list().length, 0);
    }
});

test("reapply preserves different valid parity and confirms later", async (t) => {
    const f = await fixture(t);
    const { parity } = await protectFile(f.args);
    const other = { ...parity, uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
    f.records[0].parity = other;
    delete f.records[1].parity;
    const args = {
        journal: f.journal,
        getSnapshot: f.getSnapshot,
        commit: f.commit,
    };
    assert.equal((await reconcileProtectJobs(args))[0].state, "reapplied");
    assert.deepEqual(f.records[0].parity, other);
    assert.deepEqual(f.records[1].parity, parity);
    assert.equal(
        (await f.journal.listOpen())[0].state,
        "committed-unconfirmed",
    );
    assert.equal((await reconcileProtectJobs(args))[0].state, "confirmed");
});

test("superseded protection is abandoned and uploads remain orphans", async (t) => {
    const f = await fixture(t);
    const { parity } = await protectFile(f.args);
    for (const record of f.records) record.parity = { ...parity, uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
    const result = await reconcileProtectJobs({ journal: f.journal, getSnapshot: f.getSnapshot, commit: f.commit });
    assert.equal(result[0].state, "superseded");
    assert.equal(result[0].referenced, true);
    assert.deepEqual(new Set(await f.journal.listOrphansRaw()), new Set([parity.indexId, ...parity.parts.map((p) => p.id)]));
    assert.deepEqual(await f.journal.listOrphans({ snapshot: f.getSnapshot() }), []);
});

test("protection conflict and no-op are abandoned", async (t) => {
    for (const mode of ["conflict", "noop"]) {
        const f = await fixture(t);
        await protectFile(f.args);
        for (const record of f.records) {
            if (mode === "conflict") record.parts[0].id = 9999;
            else delete record.parity;
        }
        const commit = mode === "noop" ? { ...f.commit, commitParity: async () => [] } : f.commit;
        const result = await reconcileProtectJobs({ journal: f.journal, getSnapshot: f.getSnapshot, commit });
        assert.equal(result[0].state, `abandoned-${mode}`);
        assert.ok((await f.journal.listOrphansRaw()).length);
    }
});
