import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { Buffer } from "node:buffer";
import { hashPart, combineParts } from "./sliceIntegrity.js";

globalThis.crypto ??= webcrypto;
const PART = 512 * 1024;
const data = [
    Uint8Array.from({ length: PART * 2 + 17 }, (_, i) => i % 251),
    Uint8Array.from({ length: PART + 9 }, (_, i) => (i * 7) % 253),
];
async function digest(bytes) {
    const hashes = [];
    for (let at = 0; at < bytes.length; at += PART)
        hashes.push(await hashPart(bytes.subarray(at, at + PART)));
    return combineParts(hashes);
}
async function setup({ enabled = true, reverse = false } = {}) {
    const source = (
        await readFile(
            new URL("../services/verifySlices.js", import.meta.url),
            "utf8",
        )
    ).replace(/^import .*;\r?\n/gm, "");
    const key = `deepTest${Math.random().toString(36).slice(2)}`;
    const downloads = { reverse, reads: 0, maxBytes: 0 };
    globalThis[key] = downloads;
    const prelude = `
        import * as sliceIntegrity from ${JSON.stringify(new URL("./sliceIntegrity.js", import.meta.url).href)};
        const SLICE_INTEGRITY = ${enabled};
        const encryptedSize = size => size + Math.max(1, Math.ceil(size / 524288)) * 16;
        const Api = { InputDocumentFileLocation: class { constructor(fields) { Object.assign(this, fields); } } };
        const fixture = globalThis[${JSON.stringify(key)}];
        const downloadParts = async (client, file, options) => {
            const bytes = client.bytes.get(file.location.id);
            const offsets = Array.from({length: Math.ceil(bytes.length / options.partSize)}, (_, i) => i * options.partSize);
            if (fixture.reverse) offsets.reverse();
            for (const offset of offsets) {
                fixture.reads++;
                if (client.fail) throw new Error("network");
                const part = bytes.subarray(offset, offset + options.partSize);
                fixture.maxBytes = Math.max(fixture.maxBytes, part.length);
                await options.write(part, offset);
            }
        };
    `;
    const { deepVerify } = await import(
        `data:text/javascript;base64,${Buffer.from(prelude + source).toString("base64")}`
    );
    const parts = await Promise.all(
        data.map(async (bytes, i) => ({
            id: i + 1,
            size: bytes.length,
            partsHash: await digest(bytes),
        })),
    );
    const client = {
        bytes: new Map(data.map((bytes, i) => [i + 1, bytes.slice()])),
        async getMessages(_peer, { ids }) {
            return ids
                .filter((id) => this.bytes.has(id))
                .map((id) => ({
                    id,
                    media: {
                        document: { id, size: this.bytes.get(id).length },
                    },
                }));
        },
    };
    return { deepVerify, parts, client, downloads };
}

test("recorded hashes match, progress stays bounded, and memory holds at most one part", async () => {
    const { deepVerify, parts, client, downloads } = await setup();
    const progress = [];
    const result = await deepVerify(
        client,
        { parts },
        { onProgress: (fraction, index) => progress.push([fraction, index]) },
    );
    assert.equal(result.state, "deep-ok");
    assert.equal(result.backfill, false);
    assert.deepEqual(
        result.hashes.map((item) => item.partsHash),
        parts.map((part) => part.partsHash),
    );
    assert.equal(downloads.maxBytes, PART);
    assert.equal(progress.at(-1)[0], 1);
    assert.ok(
        progress.every(
            ([fraction, index]) =>
                fraction >= 0 && fraction <= 1 && index >= 1 && index <= 2,
        ),
    );
});

test("flipped bytes and missing or wrongly sized messages report all bad slices", async () => {
    const { deepVerify, parts, client } = await setup();
    client.bytes.get(2)[0] ^= 1;
    assert.deepEqual((await deepVerify(client, { parts })).badSlices, [2]);
    client.bytes.get(1)[1] ^= 1;
    assert.deepEqual((await deepVerify(client, { parts })).badSlices, [1, 2]);
    client.bytes.delete(1);
    assert.deepEqual((await deepVerify(client, { parts })).badSlices, [1, 2]);
    client.bytes.set(1, new Uint8Array(1));
    assert.deepEqual((await deepVerify(client, { parts })).badSlices, [1, 2]);
});

test("old records backfill and out-of-order arrival preserves hashes", async () => {
    const { deepVerify, parts, client } = await setup({ reverse: true });
    const result = await deepVerify(client, {
        parts: parts.map(({ id, size }) => ({ id, size })),
    });
    assert.equal(result.state, "deep-ok");
    assert.equal(result.backfill, true);
    assert.deepEqual(
        result.hashes.map((item) => item.partsHash),
        parts.map((part) => part.partsHash),
    );
    assert.ok(result.hashes.every((item) => item.alg === "sha256-parts-512k"));
    const single = await deepVerify(client, {
        file_id: 1,
        size: parts[0].size,
        partsHash: parts[0].partsHash,
    });
    assert.equal(single.state, "deep-ok");
    assert.equal((await deepVerify(client, {})).reason, "no slices");
});

test("missing slice keeps later hashes at their original index", async () => {
    const { deepVerify, parts, client } = await setup();
    client.bytes.delete(1);
    const result = await deepVerify(client, { parts });
    assert.equal(result.state, "damaged");
    assert.equal(result.hashes.length, 2);
    assert.equal(result.hashes[0], undefined);
    assert.equal(result.hashes[1].partsHash, parts[1].partsHash);
});

test("empty slice uses the upload hash and unsupported algorithms stay unverified", async () => {
    const { deepVerify, client } = await setup();
    client.bytes.set(3, new Uint8Array());
    const partsHash = await combineParts([await hashPart(new Uint8Array())]);
    const part = { id: 3, size: 0, partsHash, alg: "sha256-parts-512k" };
    assert.equal(
        (await deepVerify(client, { parts: [part] })).state,
        "deep-ok",
    );
    const result = await deepVerify(client, {
        parts: [{ ...part, alg: "other", partsHash: "different" }],
    });
    assert.equal(result.state, "unknown");
    assert.equal(result.reason, "unsupported hash algorithm");
});

test("network failure, abort and disabled flag return unknown", async () => {
    const { deepVerify, parts, client, downloads } = await setup();
    client.fail = true;
    assert.equal((await deepVerify(client, { parts })).reason, "network");
    client.fail = false;
    downloads.reads = 0;
    const controller = new AbortController();
    const result = await deepVerify(
        client,
        { parts },
        { signal: controller.signal, onProgress: () => controller.abort() },
    );
    assert.equal(result.state, "unknown");
    assert.equal(result.reason, "aborted");
    assert.equal(downloads.reads, 1);
    const disabled = await setup({ enabled: false });
    assert.equal(
        (await disabled.deepVerify(disabled.client, { parts: disabled.parts }))
            .reason,
        "skipped",
    );
    assert.equal(disabled.downloads.reads, 0);
});
