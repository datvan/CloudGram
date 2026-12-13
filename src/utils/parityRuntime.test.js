import test from "node:test";
import assert from "node:assert/strict";
import {
    createParityRuntime,
    createSerialQueue,
    parityLevelOf,
    shouldAutoProtect,
} from "../services/parityRuntime.js";

test("setting levels", () => {
    for (const [value, expected] of [
        [null, 1],
        ["bad", 1],
        [0, 0],
        ["0", 0],
        [1, 1],
        ["1", 1],
        [2, 2],
        ["2", 2],
        [3, 1],
    ])
        assert.equal(parityLevelOf(value), expected);
});
function fixture(overrides = {}) {
    const calls = [];
    const client = {};
    const d = {
        features: { PARITY: true, SLICE_INTEGRITY: true },
        telegram: { getClient: () => client },
        account: { accountName: () => "owner", recoveryKey: () => "key" },
        drive: { getSnapshot() {}, getRecord() {}, update() {} },
        createParityCommit: () => ({}),
        createProtectJournal: () => ({}),
        createParityCoder: () => ({ terminate() {} }),
        createOpfsSink: () => ({ open() {}, estimateFreeBytes() {} }),
        createTelegramDocumentStore: () => ({}),
        protectFile: async (args) => calls.push(args),
        ...overrides,
    };
    return { d, calls };
}
test("availability checks flags, OPFS and client", async () => {
    const { d } = fixture();
    const runtime = (hasOpfs = true) =>
        createParityRuntime({ load: async () => d, hasOpfs: () => hasOpfs });
    assert.equal(await runtime().isAvailable(), true);
    assert.equal(await runtime(false).isAvailable(), false);
    d.features.PARITY = false;
    assert.equal(await runtime().isAvailable(), false);
    d.features.PARITY = true;
    d.features.SLICE_INTEGRITY = false;
    assert.equal(await runtime().isAvailable(), false);
    d.features.SLICE_INTEGRITY = true;
    d.telegram.getClient = () => {
        throw new Error();
    };
    assert.equal(await runtime().isAvailable(), false);
});
test("protect resolves level, forwards explicit level, skips off", async () => {
    const { d, calls } = fixture();
    let setting = "2";
    const runtime = createParityRuntime({
        load: async () => d,
        hasOpfs: () => true,
        setting: () => setting,
    });
    await runtime.protect("file");
    assert.equal(calls[0].m, 2);
    await runtime.protect("file", { m: 1 });
    assert.equal(calls[1].m, 1);
    setting = "0";
    await runtime.protect("file");
    assert.equal(calls.length, 2);
});
test("auto protection eligibility", () => {
    const parity = {
        v: 1,
        alg: "rs256-cauchy",
        k: 2,
        m: 1,
        partSize: 524288,
        shardSize: 5,
        uuid: "12345678-1234-4123-8123-123456789abc",
        parts: [{ id: 3, size: 5 }],
        indexId: 4,
    };
    const base = {
        record: { type: "file", parts: [{ id: 1 }, { id: 2 }] },
        level: 1,
        available: true,
        quickVerifyOk: true,
    };
    assert.equal(shouldAutoProtect(base), true);
    for (const change of [
        { record: { ...base.record, parts: [{}] } },
        { record: { ...base.record, parity } },
        { quickVerifyOk: false },
        { level: 0 },
        { available: false },
    ])
        assert.equal(shouldAutoProtect({ ...base, ...change }), false);
});
test("serial queue continues after failure", async () => {
    const queue = createSerialQueue();
    const events = [];
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    const first = queue(async () => {
        events.push("start1");
        await gate;
        events.push("end1");
        throw new Error("failed");
    });
    const second = queue(async () => {
        events.push("start2");
    });
    await Promise.resolve();
    assert.deepEqual(events, ["start1"]);
    release();
    await assert.rejects(first, /failed/);
    await second;
    assert.deepEqual(events, ["start1", "end1", "start2"]);
});
