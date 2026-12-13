import test from "node:test";
import assert from "node:assert/strict";
import { createProtectJournal } from "../services/protectJournal.js";

function memoryStore() {
    const rows = new Map();
    const keyOf = (owner, id) => JSON.stringify([owner, id]);
    return {
        get: async (owner, id) => structuredClone(rows.get(keyOf(owner, id))),
        list: async () => structuredClone([...rows.values()]),
        compareAndSet: async (owner, id, expected, row) => {
            const key = keyOf(owner, id);
            if ((rows.get(key)?.revision ?? null) !== expected) return false;
            rows.set(key, structuredClone(row));
            return true;
        },
    };
}
const vaultKey = () =>
    crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
    ]);
const job = (jobId) => ({
    jobId,
    fileId: "file",
    kind: "protect",
    uuid: "uuid",
    k: 2,
    m: 1,
    plannedShards: [{ ordinal: 0, kind: "parity", size: 10 }],
});
const sent = (ordinal, id) => ({ ordinal, kind: "parity", id, size: 10 });

test("orphan listing requires snapshot and excludes live references", async () => {
    const journal = createProtectJournal({ owner: "alice", key: await vaultKey(), store: memoryStore() });
    await journal.startJob(job("abandoned"));
    await journal.markSent("abandoned", sent(0, 10));
    await journal.markSent("abandoned", sent(1, 20));
    await journal.abandon("abandoned");
    await assert.rejects(journal.listOrphans(), { message: "listOrphans needs a snapshot" });
    assert.deepEqual(await journal.listOrphans({ snapshot: { records: [{ id: "f", type: "file", file_id: 10 }] } }), [20]);
    assert.deepEqual(await journal.listOrphansRaw(), [10, 20]);
});

test("state machine, idempotency, orphan listing and restart", async () => {
    const store = memoryStore();
    const key = await vaultKey();
    let journal = createProtectJournal({ owner: "alice", key, store });
    await journal.startJob(job("active"));
    await journal.markSent("active", sent(0, 10));
    await journal.markSent("active", sent(0, 10));
    await assert.rejects(
        journal.markSent("active", sent(0, 11)),
        /Conflicting/,
    );
    await journal.markIndexSent("active", { id: 12, hash: "hash" });
    await journal.startJob(job("abandoned"));
    await journal.markSent("abandoned", sent(0, 20));
    await journal.abandon("abandoned");
    await journal.startJob(job("committed"));
    await journal.markSent("committed", sent(0, 30));
    await journal.markCommitted("committed", {
        recordUpdatedAt: 42,
        swaps: [{ fileIds: ["file"], oldId: 1, newId: 30 }],
    });
    journal = createProtectJournal({ owner: "alice", key, store });
    assert.deepEqual((await journal.getJob("active")).sent, [sent(0, 10)]);
    assert.deepEqual(await journal.listOrphans({ snapshot: { records: [] } }), [10, 12, 20]);
    assert.equal(
        (await journal.getJob("committed")).state,
        "committed-unconfirmed",
    );
    assert.equal((await journal.confirm("committed")).state, "done");
    assert.deepEqual(
        (await journal.listOpen()).map((item) => item.jobId),
        ["active", "abandoned"],
    );
    assert.deepEqual(await journal.listOrphans({ snapshot: { records: [] } }), [10, 12, 20]);
    const rows = await store.list();
    assert.equal(JSON.stringify(rows).includes('"fileId"'), false);
});

test("owner isolation and illegal transitions", async () => {
    const store = memoryStore();
    const key = await vaultKey();
    const alice = createProtectJournal({ owner: "alice", key, store });
    const bob = createProtectJournal({ owner: "bob", key, store });
    await alice.startJob(job("same"));
    assert.equal(await bob.getJob("same"), null);
    assert.deepEqual(await bob.listOpen(), []);
    assert.deepEqual(await bob.listOrphans({ snapshot: { records: [] } }), []);
    await bob.startJob(job("same"));
    await assert.rejects(alice.startJob(job("same")), /exists/);
    await assert.rejects(alice.confirm("same"), /not committed/);
    await assert.rejects(alice.markSent("missing", sent(0, 1)), /not started/);
    await alice.abandon("same");
    await assert.rejects(alice.markSent("same", sent(0, 1)), /not started/);
    await assert.rejects(alice.markIndexSent("same", { id: 1 }), /not started/);
    await assert.rejects(
        alice.markCommitted("same", { swaps: [] }),
        /not started/,
    );
    await assert.rejects(alice.abandon("same"), /not started/);
    await bob.markCommitted("same", { swaps: [] });
    assert.equal((await bob.abandon("same")).state, "abandoned");
    await assert.rejects(bob.confirm("same"), /not committed/);
});

test("concurrent writes keep every sent id", async () => {
    const store = memoryStore();
    const key = await vaultKey();
    const a = createProtectJournal({ owner: "alice", key, store });
    const b = createProtectJournal({ owner: "alice", key, store });
    await a.startJob(job("job"));
    await Promise.all([
        a.markSent("job", sent(0, 1)),
        b.markSent("job", sent(1, 2)),
    ]);
    assert.deepEqual(new Set(await a.listOrphans({ snapshot: { records: [] } })), new Set([1, 2]));
});

test("committed baseline and parity survive restart; absent fields remain undefined", async () => {
    const store = memoryStore();
    const key = await vaultKey();
    let journal = createProtectJournal({ owner: "alice", key, store });
    const startedParts = [
        { id: 1, size: 0 },
        { id: 2, size: 10 },
    ];
    const parity = { parts: [{ id: 30, size: 10 }], indexId: 40 };
    await journal.startJob(job("with"));
    await journal.markCommitted("with", { swaps: [], startedParts, parity });
    await journal.startJob(job("without"));
    await journal.markCommitted("without", { swaps: [] });
    journal = createProtectJournal({ owner: "alice", key, store });
    const saved = await journal.getJob("with");
    assert.deepEqual(saved.startedParts, startedParts);
    assert.deepEqual(saved.parity, parity);
    const open = await journal.listOpen();
    assert.deepEqual(
        open.find((item) => item.jobId === "with"),
        saved,
    );
    assert.equal((await journal.getJob("without")).startedParts, undefined);
    assert.equal((await journal.getJob("without")).parity, undefined);
});

test("invalid startedParts are rejected without committing", async () => {
    const journal = createProtectJournal({
        owner: "alice",
        key: await vaultKey(),
        store: memoryStore(),
    });
    await journal.startJob(job("invalid"));
    for (const startedParts of [
        null,
        {},
        [null],
        Array(1),
        [[]],
        [{ id: 0, size: 0 }],
        [{ id: 1.5, size: 0 }],
        [{ id: 1, size: -1 }],
        [{ id: 1, size: 0.5 }],
        [{ id: 1 }],
    ]) {
        await assert.rejects(
            journal.markCommitted("invalid", { swaps: [], startedParts }),
            { message: "Invalid startedParts" },
        );
        assert.equal((await journal.getJob("invalid")).state, "started");
    }
});
