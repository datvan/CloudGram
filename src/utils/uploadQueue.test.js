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

test("reapplied jobs retry at next client change", async () => {
    const source = await readFile(new URL("./uploadQueue.js", import.meta.url), "utf8");
    const match = source.match(/export async function reconcileParityScope\([\s\S]*?\n}\n/);
    const { reconcileParityScope } = await import(`data:text/javascript,${encodeURIComponent(match[0])}`);
    const scope = {}, done = new WeakSet(), pending = new WeakSet(); let calls = 0;
    const reconcile = async () => [{ status: "fulfilled", value: [{ state: ++calls === 1 ? "reapplied" : "confirmed" }] }];
    await reconcileParityScope(scope, done, pending, () => scope, reconcile, () => {});
    assert.equal(done.has(scope), false);
    await reconcileParityScope(scope, done, pending, () => scope, reconcile, () => {});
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
