import { readFile } from "node:fs/promises";
import { createMemoryDocumentStore } from "./memoryDocumentStore.js";
import { createMemorySink } from "./memorySink.js";
import { createParityCoder } from "../../services/parityWorker.js";
import { PART } from "../../services/documentStore.js";
import { encryptedSize } from "../../services/fileCrypto.js";
import {
    encodeIndex,
    decodeIndex,
    indexHash,
} from "../../services/recoveryIndex.js";

const url = new URL("../../services/protectPass.js", import.meta.url);
const source = (await readFile(url, "utf8"))
    .replace(
        'import { PARITY, SLICE_INTEGRITY } from "../config/features.js";',
        "const PARITY = true, SLICE_INTEGRITY = true;",
    )
    .replaceAll(
        /from "(\.\.\/utils\/[^"]+|\.\/[^"]+)"/g,
        (_, path) => `from "${new URL(path, url).href}"`,
    );
const { runProtectPass } = await import(
    `data:text/javascript,${encodeURIComponent(source)}`
);

export async function protectedFixture({
    sizes = [PART * 2 + 11, PART * 2 + 7, PART + 5],
    m = 1,
    enc = false,
} = {}) {
    const store = createMemoryDocumentStore();
    const coder = createParityCoder({ inline: true });
    const uuid = "12345678-1234-4123-8123-123456789abc";
    const parts = [];
    for (let i = 0; i < sizes.length; i++) {
        const size = enc ? encryptedSize(sizes[i]) : sizes[i];
        const bytes = Uint8Array.from(
            { length: size },
            (_, j) => (j * 13 + i * 47 + (j >>> 12)) % 256,
        );
        const uploaded = await store.uploadDocument({
            name: "data",
            mime: "application/octet-stream",
            caption: "",
            size,
            readPart: async (p) => bytes.slice(p * PART, (p + 1) * PART),
        });
        parts.push({
            ...uploaded,
            size: sizes[i],
            ...(enc ? { enc: { v: 1 } } : {}),
        });
    }
    const sink = createMemorySink();
    const pass = await runProtectPass({
        record: { parts },
        store,
        coder,
        openSink: sink.open,
        m,
        uuid,
        estimateFreeBytes: async () => Infinity,
    });
    const parity = [];
    for (const file of pass.parityFiles)
        parity.push(
            await store.uploadDocument({
                name: "parity",
                mime: "application/octet-stream",
                caption: "",
                size: file.size,
                readPart: file.readPart,
            }),
        );
    const key = await crypto.subtle.generateKey(
        { name: "AES-GCM", length: 256 },
        true,
        ["encrypt", "decrypt"],
    );
    const input = {
        uuid,
        k: parts.length,
        m,
        shardSize: pass.shardSize,
        shards: pass.shards.map((s, i) => ({
            ...s,
            id: i < parts.length ? parts[i].id : parity[i - parts.length].id,
        })),
    };
    const bytes = await encodeIndex(input, key);
    const uploadedIndex = await store.uploadDocument({
        name: "index",
        mime: "application/octet-stream",
        caption: "",
        size: bytes.length,
        readPart: async (p) => bytes.slice(p * PART, (p + 1) * PART),
    });
    const record = {
        parts,
        parity: {
            v: 1,
            alg: "rs256-cauchy",
            k: parts.length,
            m,
            partSize: PART,
            shardSize: pass.shardSize,
            uuid,
            parts: parity,
            indexId: uploadedIndex.id,
            indexHash: await indexHash(bytes),
        },
    };
    const index = await decodeIndex(bytes, key);
    store.calls.length = 0;
    return { record, store, index, key, bytesOf: store.bytesOf };
}
