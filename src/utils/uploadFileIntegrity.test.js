import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { encryptJson, decryptJson } from "../services/crypto.js";

async function load(results) {
    let source = await readFile(
        new URL("./uploadFile.js", import.meta.url),
        "utf8",
    );
    source = source.replace(/^import\s+[\s\S]*?\s+from\s+"[^"]+";\r?\n/gm, "");
    globalThis.uploadResults = [...results];
    const prelude = `
        const Api = {}, errors = { RPCError: class extends Error {} };
        const FILE_ENCRYPTION = false, SPLIT_RAW = true;
        const turns = () => ({ take: async () => {}, give: () => {} });
        const sliceLimit = () => 2;
        const splitSizes = (size, limit) => Array.from({length: Math.ceil(size / limit)}, (_, i) => Math.min(limit, size - i * limit));
        const pieceName = (name, i) => name + i;
        const typeOf = () => 'application/octet-stream';
        const makeThumb = async () => null;
        const uploadParts = async () => globalThis.uploadResults.shift();
    `;
    return (
        await import(
            `data:text/javascript;base64,${Buffer.from(prelude + source).toString("base64")}`
        )
    ).default;
}

const hash = (n) => ({
    partsHash: String(n).repeat(64),
    alg: "sha256-parts-512k",
});
const entry = (id, n) => ({ id, size: 2, ...hash(n), hashSource: "upload" });

async function run(results, resume = {}) {
    const upload = await load(results);
    const file = new Blob(["abcdef"]);
    file.name = "test";
    let id = resume.pieces?.length ?? 0;
    return upload("id", file, {
        resume,
        quiet: true,
        client: { sendFile: async () => ({ id: ++id }) },
    });
}

test("split uploads retain each transfer hash in order", async () => {
    const result = await run([hash(1), hash(2), hash(3)]);
    assert.deepEqual(result.changes.parts, [
        entry(1, 1),
        entry(2, 2),
        entry(3, 3),
    ]);
});

test("tree encryption round-trips old and new records", async () => {
    const key = await crypto.subtle.generateKey(
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
    );
    for (const parts of [[{ id: 1, size: 2 }], [entry(1, 1)]]) {
        const record = { id: "file", parts };
        const sealed = await encryptJson(key, record, "tree", {
            compress: true,
        });
        assert.deepEqual(await decryptJson(key, sealed, "tree"), record);
    }
});

test("resume retains saved slice metadata", async () => {
    const resume = JSON.parse(JSON.stringify({ pieces: [entry(1, 1)] }));
    const result = await run([hash(2), hash(3)], resume);
    assert.deepEqual(result.changes.parts, [
        entry(1, 1),
        entry(2, 2),
        entry(3, 3),
    ]);
});

test("missing hashes and flag-off results preserve old shape", async () => {
    for (const results of [
        [hash(1), { partsHash: undefined, alg: "sha256-parts-512k" }, hash(3)],
        [{}, {}, {}],
    ]) {
        const result = await run(results);
        assert.deepEqual(result.changes.parts[1], { id: 2, size: 2 });
        if (!results[0]?.partsHash)
            assert.deepEqual(result.changes.parts, [
                { id: 1, size: 2 },
                { id: 2, size: 2 },
                { id: 3, size: 2 },
            ]);
    }
});
