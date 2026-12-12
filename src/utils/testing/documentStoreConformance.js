import { test } from "node:test";
import assert from "node:assert/strict";
import { PART } from "../../services/documentStore.js";
import { ALG, combineParts, hashPart } from "../sliceIntegrity.js";

export function runDocumentStoreConformance(createStore) {
    test("document upload and part reads", async () => {
        const store = createStore();
        for (const size of [0, 17, PART, PART * 2, PART * 3 + 19]) {
            const bytes = Uint8Array.from({ length: size }, (_, i) => i % 251);
            const hashes = [];
            for (let offset = 0; offset < size; offset += PART)
                hashes.push(await hashPart(bytes.slice(offset, offset + PART)));
            const result = await store.uploadDocument({
                name: "n",
                mime: "application/octet-stream",
                caption: "c",
                size,
                readPart: async (i) => bytes.slice(i * PART, (i + 1) * PART),
            });
            assert.equal(result.partsHash, await combineParts(hashes));
            assert.equal(result.alg, ALG);
            assert.equal(result.size, size);
            assert.deepEqual(await store.getDocuments([result.id]), [
                { id: result.id, size, name: "n", caption: "c" },
            ]);
            for (let i = 0; i * PART < size; i++)
                assert.deepEqual(
                    await store.readPart(result.id, i, {}),
                    bytes.slice(i * PART, (i + 1) * PART),
                );
            await assert.rejects(
                store.readPart(result.id, Math.ceil(size / PART), {}),
                { code: "RANGE" },
            );
            await store.deleteMessages([result.id]);
            assert.deepEqual(await store.getDocuments([result.id]), [null]);
            await assert.rejects(store.readPart(result.id, 0, {}), {
                code: "MISSING",
            });
        }
    });
}
