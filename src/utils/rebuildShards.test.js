import test from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { Buffer } from "node:buffer";
import { setImmediate } from "node:timers/promises";
import { protectedFixture } from "./testing/protectedFixture.js";
import { createMemorySink } from "./testing/memorySink.js";
import { createParityCoder } from "../services/parityWorker.js";
import { PART } from "../services/documentStore.js";
import { scanShards } from "../services/scanShards.js";
import { rebuildShards } from "../services/rebuildShards.js";

async function setup(options) {
    const f = await protectedFixture(options);
    f.sinks = createMemorySink();
    f.coder = createParityCoder({ inline: true });
    f.original = [...f.record.parts, ...f.record.parity.parts].map((s) =>
        f.bytesOf(s.id),
    );
    return f;
}
async function run(f, options = {}) {
    const scan =
        options.scan ??
        (await scanShards({
            ...f,
            index: options.index === undefined ? f.index : options.index,
        }));
    return rebuildShards({
        ...f,
        scan,
        openSink: f.sinks.open,
        estimateFreeBytes: async () => Infinity,
        ...options,
    });
}
async function verify(f, result, indices) {
    assert.deepEqual(
        result.rebuilt.map((s) =>
            s.kind === "data" ? s.ordinal : f.record.parts.length + s.ordinal,
        ),
        indices,
    );
    for (const item of result.rebuilt) {
        const i =
            item.kind === "data"
                ? item.ordinal
                : f.record.parts.length + item.ordinal;
        const chunks = [];
        for (let p = 0; p * PART < item.file.size; p++)
            chunks.push(await item.file.readPart(p));
        assert.deepEqual(
            Buffer.concat(chunks.map((x) => Buffer.from(x))),
            Buffer.from(f.original[i]),
        );
        assert.equal(item.partsHash, f.index.shards[i].partsHash);
        await item.discard();
    }
    assert.equal(f.sinks.list().length, 0);
    assert.ok(
        f.store.calls.every(
            (c) => !["uploadDocument", "deleteMessages"].includes(c.op),
        ),
    );
}

test("whole data and parity losses, two losses, and encrypted sizes", async () => {
    for (const [m, lost, enc] of [
        [1, [0], false],
        [1, [3], false],
        [2, [0, 1], false],
        [2, [1, 3], false],
        [1, [0], true],
    ]) {
        const f = await setup({ m, enc });
        const entries = [...f.record.parts, ...f.record.parity.parts];
        for (const i of lost) f.store.remove(entries[i].id);
        await verify(f, await run(f), lost);
    }
});
test("scattered damage and read ahead produce identical bytes", async () => {
    const f = await setup();
    f.store.flipByte(f.record.parts[0].id, 7);
    f.store.flipByte(f.record.parts[1].id, PART + 9);
    for (const readAhead of [1, 6, 16])
        await verify(f, await run(f, { readAhead }), [0, 1]);
});
test("overlapping damage refuses before opening sinks", async () => {
    const f = await setup();
    f.store.flipByte(f.record.parts[0].id, 1);
    f.store.flipByte(f.record.parts[1].id, 1);
    await assert.rejects(run(f), {
        code: "UNRECOVERABLE",
        unrecoverableParts: [0],
    });
    assert.equal(f.sinks.list().length, 0);
    assert.ok(
        f.store.calls.every(
            (c) => !["uploadDocument", "deleteMessages"].includes(c.op),
        ),
    );
});
test("truncation and index-free fallback", async () => {
    for (const index of [true, false]) {
        const f = await setup();
        f.store.truncate(f.record.parts[0].id, PART + 10);
        await verify(f, await run(f, { index: index ? f.index : null }), [0]);
    }
});
test("missing trusted hash refuses before reads; quota and healthy preconditions", async () => {
    const f = await setup();
    f.store.remove(f.record.parts[0].id);
    const scan = await scanShards(f);
    delete f.record.parts[0].partsHash;
    f.store.calls.length = 0;
    await assert.rejects(run(f, { scan, index: null }), {
        code: "UNVERIFIABLE",
    });
    assert.equal(f.store.calls.length, 0);
    await assert.rejects(run(f, { scan, estimateFreeBytes: async () => 0 }), {
        code: "NO_SPACE",
    });
    assert.equal(f.sinks.list().length, 0);
});
test("wrong reconstruction and changed source discard sinks", async () => {
    for (const changed of [false, true]) {
        const f = await setup();
        f.store.remove(f.record.parts[0].id);
        const scan = await scanShards(f);
        if (changed) f.store.flipByte(f.record.parts[1].id, 1);
        const coder = changed
            ? f.coder
            : {
                  ...f.coder,
                  async rebuild(args) {
                      const result = await f.coder.rebuild(args);
                      result[0][0] ^= 1;
                      return result;
                  },
              };
        await assert.rejects(run(f, { scan, coder }), {
            code: changed ? "SOURCE_CHANGED" : "REBUILD_MISMATCH",
        });
        assert.equal(f.sinks.list().length, 0);
        assert.ok(
            f.store.calls.every(
                (c) => !["uploadDocument", "deleteMessages"].includes(c.op),
            ),
        );
    }
});
test("index hash fallback and unknown shard preconditions", async () => {
    const f = await setup();
    delete f.record.parts[0].partsHash;
    f.store.remove(f.record.parts[0].id);
    const scan = await scanShards(f);
    f.index.shards[0].partHashes[0][0] ^= 1;
    await verify(f, await run(f, { scan }), [0]);

    const g = await setup();
    delete g.record.parts[1].partsHash;
    await assert.rejects(run(g, { index: null }), { code: "UNKNOWN" });
    g.store.remove(g.record.parts[0].id);
    await verify(g, await run(g, { index: null }), [0]);
});
test("abort and concurrent failures drain reads and discard sinks", async () => {
    for (const abort of [true, false]) {
        const f = await setup();
        f.store.remove(f.record.parts[0].id);
        const scan = await scanShards(f);
        const controller = new AbortController();
        const original = f.store.readPart;
        let outstanding = 0;
        f.store.readPart = async (...args) => {
            outstanding++;
            try {
                await setImmediate();
                if (!abort && args[1] > 0) throw new Error("read failure");
                return await original(...args);
            } finally {
                outstanding--;
            }
        };
        const unhandled = [];
        const listener = (error) => unhandled.push(error);
        process.on("unhandledRejection", listener);
        try {
            await assert.rejects(
                run(f, {
                    scan,
                    signal: controller.signal,
                    onProgress: () => {
                        if (abort) controller.abort();
                    },
                }),
                abort ? { name: "AbortError" } : { message: "read failure" },
            );
            await setImmediate();
            assert.equal(outstanding, 0);
            assert.deepEqual(unhandled, []);
            assert.equal(f.sinks.list().length, 0);
            assert.ok(
                f.store.calls.every(
                    (c) => !["uploadDocument", "deleteMessages"].includes(c.op),
                ),
            );
        } finally {
            process.off("unhandledRejection", listener);
        }
    }
});

test("changed id cannot provide missing expected hash", async () => {
    const f = await setup();
    f.store.remove(f.record.parts[0].id);
    const scan = await scanShards(f);
    delete f.record.parts[0].partsHash;
    f.index.shards[0].id += 10000;
    await assert.rejects(run(f, { scan }), { code: "UNVERIFIABLE" });
});
