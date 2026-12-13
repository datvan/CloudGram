import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("failed parity reconciliation retries on next client change", async () => {
    const source = await readFile(
        new URL("./uploadQueue.js", import.meta.url),
        "utf8",
    );
    const match = source.match(
        /export async function reconcileParityScope\([\s\S]*?\n}\n/,
    );
    assert.ok(match);
    const { reconcileParityScope } = await import(
        `data:text/javascript,${encodeURIComponent(match[0])}`
    );
    const done = new WeakSet(),
        pending = new WeakSet(),
        scope = {};
    let calls = 0;
    const reconcile = async () => {
        if (++calls === 1) throw new Error("offline");
    };
    const log = () => {};
    await reconcileParityScope(
        scope,
        done,
        pending,
        () => scope,
        reconcile,
        log,
    );
    assert.equal(done.has(scope), false);
    await reconcileParityScope(
        scope,
        done,
        pending,
        () => scope,
        reconcile,
        log,
    );
    assert.equal(done.has(scope), true);
    assert.equal(calls, 2);
});

test("reconcile waits behind parity work", async () => {
    const source = await readFile(
        new URL("./uploadQueue.js", import.meta.url),
        "utf8",
    );
    const match = source.match(
        /export async function reconcileParityScope\([\s\S]*?\n}\n/,
    );
    const { reconcileParityScope } = await import(
        `data:text/javascript,${encodeURIComponent(match[0])}`
    );
    let release;
    const gate = new Promise((r) => {
        release = r;
    });
    let tail = gate;
    const queue = (job) => {
        const result = tail.then(job);
        tail = result.catch(() => {});
        return result;
    };
    const scope = {};
    let ran = false;
    const pending = reconcileParityScope(
        scope,
        new WeakSet(),
        new WeakSet(),
        () => scope,
        async () => {
            ran = true;
        },
        () => {},
        queue,
    );
    await Promise.resolve();
    assert.equal(ran, false);
    release();
    await pending;
    assert.equal(ran, true);
});

test("reapplied jobs wait for scheduled follow-up", async () => {
    const source = await readFile(new URL("./uploadQueue.js", import.meta.url), "utf8");
    const match = source.match(/export async function reconcileParityScope\([\s\S]*?\n}\n/);
    const { reconcileParityScope } = await import(`data:text/javascript,${encodeURIComponent(match[0])}`);
    const scope = {}, done = new WeakSet(), pending = new WeakSet(); let calls = 0;
    const reconcile = async () => [{ status: "fulfilled", value: [{ state: ++calls === 1 ? "reapplied" : "confirmed" }] }];
    let timer;
    await reconcileParityScope(scope, done, pending, () => scope, reconcile, () => {}, undefined, (fn) => { timer = fn; });
    assert.equal(done.has(scope), false);
    await reconcileParityScope(scope, done, pending, () => scope, reconcile, () => {});
    assert.equal(calls, 1);
    await timer();
    assert.equal(done.has(scope), true);
    assert.equal(calls, 2);
});

test("reconcile schedules one queued follow-up and cancels on scope change", async () => {
    const source = await readFile(new URL("./uploadQueue.js", import.meta.url), "utf8");
    const match = source.match(/export async function reconcileParityScope\([\s\S]*?\n}\n/);
    const { reconcileParityScope } = await import(`data:text/javascript,${encodeURIComponent(match[0])}`);
    for (const change of [false, true]) {
        const scope = {}, done = new WeakSet(), pending = new WeakSet();
        let current = scope, calls = 0, queued = 0, timer;
        const reconcile = async () => [{ status: "fulfilled", value: [{ state: ++calls === 1 ? "reapplied" : "committed" }] }];
        const schedule = (fn, delay) => { assert.equal(delay, 20000); timer = fn; return { unref() {} }; };
        const queue = async (job) => { queued++; return job(); };
        await reconcileParityScope(scope, done, pending, () => current, reconcile, () => {}, queue, schedule);
        assert.equal(typeof timer, "function");
        if (change) current = {};
        await timer();
        assert.equal(calls, change ? 1 : 2);
        assert.equal(queued, change ? 1 : 2);
    }
});

test("follow-ups stop after three delays and use serial queue", async () => {
    const source = await readFile(new URL("./uploadQueue.js", import.meta.url), "utf8");
    const match = source.match(/export async function reconcileParityScope\([\s\S]*?\n}\n/);
    const { reconcileParityScope } = await import(`data:text/javascript,${encodeURIComponent(match[0])}`);
    const scope = {}, done = new WeakSet(), pending = new WeakSet(), timers = [];
    let calls = 0, queued = 0;
    await reconcileParityScope(scope, done, pending, () => scope,
        async () => { calls++; return [{ state: "reapplied" }]; }, () => {},
        async (job) => { queued++; return job(); },
        (fn, delay) => { timers.push({ fn, delay }); });
    for (const delay of [20000, 60000, 180000]) {
        const timer = timers.shift();
        assert.equal(timer.delay, delay);
        await timer.fn();
    }
    assert.equal(timers.length, 0);
    assert.equal(calls, 4);
    assert.equal(queued, 4);
    assert.equal(pending.has(scope), false);
});
