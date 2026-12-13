import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { setImmediate } from "node:timers";

async function load(enabled = true) {
    let source = await readFile(
        new URL("../services/verifySlices.js", import.meta.url),
        "utf8",
    );
    source = source.replace(/^import .*;\r?\n/gm, "");
    const prelude = `const SLICE_INTEGRITY = ${enabled}; const encryptedSize = size => size + Math.max(1, Math.ceil(size / 524288)) * 16;\n`;
    return (
        await import(
            `data:text/javascript;base64,${Buffer.from(prelude + source).toString("base64")}`
        )
    ).quickVerify;
}

const parts = [
    { id: 1, size: 10 },
    { id: 2, size: 20 },
];
const message = (id, size) => ({ id, media: { document: { size } } });
const client = (messages) => ({ getMessages: async () => messages });

test("quick verification checks messages and stored sizes", async () => {
    const verify = await load();
    assert.equal(
        (await verify(client([message(2, 20), message(1, 10)]), { parts }))
            .state,
        "quick-ok",
    );
    assert.deepEqual(
        (await verify(client([message(1, 10)]), { parts })).badSlices,
        [2],
    );
    assert.deepEqual(
        (await verify(client([message(1, 9), message(2, 20)]), { parts }))
            .badSlices,
        [1],
    );
    assert.equal(
        (
            await verify(client([message(1, 26), message(2, 20)]), {
                parts: [{ ...parts[0], enc: {} }, parts[1]],
            })
        ).state,
        "quick-ok",
    );
    assert.equal(
        (await verify(client([]), { parts: [parts[0]] })).reason,
        "not split",
    );
    assert.equal(
        (await (await load(false))(client([]), { parts })).reason,
        "skipped",
    );
});

test("errors and aborts are unknown, including after a missing batch", async () => {
    const verify = await load();
    const many = Array.from({ length: 101 }, (_, id) => ({ id, size: 1 }));
    let calls = 0;
    const failing = {
        getMessages: async () => {
            if (++calls === 2) throw new Error("network");
            return [];
        },
    };
    const result = await verify(failing, { parts: many });
    assert.equal(result.state, "unknown");
    assert.equal(result.reason, "network");
    assert.deepEqual(result.badSlices, []);
    const controller = new AbortController();
    const aborted = await verify(
        {
            getMessages: async () => {
                controller.abort();
                return [];
            },
        },
        { parts },
        { signal: controller.signal },
    );
    assert.equal(aborted.state, "unknown");
    assert.equal(aborted.reason, "aborted");
});

test("background hook writes only a current, known result", async () => {
    const queue = await readFile(
        new URL("./uploadQueue.js", import.meta.url),
        "utf8",
    );
    const start = queue.indexOf("function verifyUploadedSlices(");
    const end = queue.indexOf("\n}\n", start) + 2;
    const functionSource = queue.slice(start, end);
    assert.ok(start >= 0 && end > start);
    const scope = {};
    let signal = new AbortController().signal;
    let result;
    let integrity;
    const writes = [];
    const hook = new Function(
        "quickVerify",
        "uploadScopeSignal",
        "uploadScope",
        "getRecord",
        "update",
        `${functionSource}; return verifyUploadedSlices;`,
    )(
        async () => result,
        () => signal,
        () => scope,
        () => ({ parts, integrity }),
        (...args) => writes.push(args),
    );
    result = { state: "unknown" };
    hook(client([]), "file", parts, scope);
    await new Promise(setImmediate);
    assert.equal(writes.length, 0);
    result = { state: "damaged", badSlices: [2], checkedAt: 1, level: "quick" };
    const controller = new AbortController();
    signal = controller.signal;
    controller.abort();
    hook(client([]), "file", parts, scope);
    await new Promise(setImmediate);
    assert.equal(writes.length, 0);
    signal = new AbortController().signal;
    hook(client([]), "file", parts, scope);
    await new Promise(setImmediate);
    assert.deepEqual(writes[0][1].integrity, result);
    assert.deepEqual(writes[0][2], {
        preserveModifiedAt: true,
        preserveContentHash: true,
    });
    for (const existing of [
        { level: "deep", checkedAt: 0 },
        { level: "quick", checkedAt: 1 },
        { level: "quick", checkedAt: 2 },
    ]) {
        integrity = existing;
        hook(client([]), "file", parts, scope);
        await new Promise(setImmediate);
        assert.equal(writes.length, 1);
    }
    integrity = { level: "quick", checkedAt: 0 };
    hook(client([]), "file", parts, scope);
    await new Promise(setImmediate);
    assert.equal(writes.length, 2);
    assert.match(queue, /outcome === "stored"\s*&&\s*SLICE_INTEGRITY/);
});
