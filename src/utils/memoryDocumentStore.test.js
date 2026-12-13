import { test } from "node:test";
import assert from "node:assert/strict";
import {
    createMemoryDocumentStore,
    CrashError,
} from "./testing/memoryDocumentStore.js";
import { createMemorySink } from "./testing/memorySink.js";
import { runDocumentStoreConformance } from "./testing/documentStoreConformance.js";
import { PART } from "../services/documentStore.js";

runDocumentStoreConformance(createMemoryDocumentStore);

test("fixture mutation, faults, crashes and abort", async () => {
    const store = createMemoryDocumentStore();
    const id = store.seed(new Uint8Array([1, 2, 3]), { name: "x" });
    store.corruptPart(id, 0, (part) => {
        part[0] = 9;
    });
    store.flipByte(id, 1);
    store.truncate(id, 2);
    assert.deepEqual(await store.readPart(id, 0), new Uint8Array([9, 3]));
    assert.deepEqual(store.bytesOf(id), new Uint8Array([9, 3]));
    const error = new Error("injected");
    store.failNext("getDocuments", error);
    await assert.rejects(store.getDocuments([id]), error);
    store.failAfter("readPart", 1, error);
    await store.readPart(id, 0);
    await assert.rejects(store.readPart(id, 0), error);
    store.crashAfter("deleteMessages", 1);
    await assert.rejects(store.deleteMessages([id]), CrashError);
    assert.deepEqual(store.deleted, [id]);
    assert.deepEqual(await store.getDocuments([id]), [null]);
    const id2 = store.seed(new Uint8Array([1]));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        store.readPart(id2, 0, { signal: controller.signal }),
        { code: "ABORTED" },
    );
    store.remove(id2);
    await assert.rejects(store.readPart(id2, 0), { code: "MISSING" });
    assert.ok(store.calls.length);
});

test("sink appends, finalizes and discards", async () => {
    const sink = createMemorySink();
    const file = sink.open("x");
    await file.append(new Uint8Array(PART));
    await file.append(new Uint8Array([3, 4]));
    assert.equal(file.size, PART + 2);
    const result = await file.finalize();
    assert.equal((await result.readPart(0)).length, PART);
    assert.deepEqual(await result.readPart(1), new Uint8Array([3, 4]));
    assert.equal(sink.list().length, 1);
    await file.discard();
    assert.equal(sink.list().length, 0);
});
