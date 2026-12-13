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
