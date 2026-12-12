import test from "node:test";
import assert from "node:assert/strict";
import {
    encodeIndex,
    decodeIndex,
    indexHash,
    partCount,
    tableTrusted,
} from "../services/recoveryIndex.js";
import { encryptBytes, fromBase64 } from "../services/crypto.js";
import { ALG, combineParts } from "./sliceIntegrity.js";

const key = () =>
    crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
        "encrypt",
        "decrypt",
    ]);
const uuid = "12345678-1234-4123-8123-123456789abc";
async function fixture(k, m, counts) {
    const shardSize = Math.max(...counts) * 524288;
    const shards = [];
    for (let i = 0; i < k + m; i += 1) {
        const count = i >= k ? partCount(shardSize) : counts[i];
        const partHashes = Array.from({ length: Math.max(1, count) }, (_, j) =>
            new Uint8Array(32).fill((i + j) % 256),
        );
        shards.push({
            kind: i < k ? "data" : "parity",
            ordinal: i < k ? i : i - k,
            id: i + 1,
            size: i >= k ? shardSize : count * 524288,
            partsHash: await combineParts(partHashes),
            alg: ALG,
            partHashes,
        });
    }
    return { uuid, k, m, shardSize, shards };
}
const code = (expected) => (error) =>
    error.name === "RecoveryIndexError" && error.code === expected;
async function container(header, table, secret, length) {
    const json = new TextEncoder().encode(JSON.stringify(header));
    const plain = new Uint8Array(4 + json.length + table.length);
    new DataView(plain.buffer).setUint32(0, length ?? json.length);
    plain.set(json, 4);
    plain.set(table, 4 + json.length);
    const encrypted = await encryptBytes(secret, plain, "CGR1\u0001");
    return new Uint8Array([
        ...new TextEncoder().encode("CGR1"),
        1,
        ...fromBase64(encrypted.iv),
        ...fromBase64(encrypted.ct),
    ]);
}

test("round trips large tables, zero size, trust and stable hash", async () => {
    const secret = await key();
    for (const [k, m, counts] of [
        [3, 1, [0, 101, 150]],
        [4, 2, [80, 100, 120, 140]],
    ]) {
        const input = await fixture(k, m, counts);
        const bytes = await encodeIndex(input, secret);
        assert.deepEqual(await decodeIndex(bytes, secret), input);
        assert.equal(await indexHash(bytes), await indexHash(bytes.slice()));
        assert.equal((await indexHash(bytes)).length, 64);
        assert.equal(await tableTrusted(input.shards[0]), true);
        assert.equal(
            await tableTrusted({
                ...input.shards[0],
                partsHash: "0".repeat(64),
            }),
            false,
        );
        assert.equal(
            await tableTrusted({ ...input.shards[0], alg: "other" }),
            false,
        );
    }
    assert.equal(partCount(0), 1);
    assert.equal(partCount(524289), 2);
});

test("rejects wrong key, tampering, version and truncation", async () => {
    const secret = await key();
    const bytes = await encodeIndex(await fixture(3, 1, [0, 1, 1]), secret);
    await assert.rejects(decodeIndex(bytes, await key()), code("DECRYPT"));
    for (const [pos, expected] of [
        [0, "MAGIC"],
        [5, "DECRYPT"],
        [Math.floor(bytes.length / 2), "DECRYPT"],
        [bytes.length - 1, "DECRYPT"],
        [4, "VERSION"],
    ]) {
        const altered = bytes.slice();
        altered[pos] ^= 1;
        await assert.rejects(decodeIndex(altered, secret), code(expected));
    }
    for (let i = 0; i < bytes.length; i += 1) {
        await assert.rejects(
            decodeIndex(bytes.slice(0, i), secret),
            code(i < 33 ? "TRUNCATED" : "DECRYPT"),
        );
    }
});

test("rejects malformed authenticated header and table", async () => {
    const secret = await key();
    const input = await fixture(3, 1, [0, 1, 1]);
    const shards = input.shards.map(({ partHashes, ...rest }) => ({
        ...rest,
        count: partHashes.length,
    }));
    const header = { ...input, shards };
    const table = new Uint8Array(shards.length * 32);
    await assert.rejects(
        decodeIndex(await container(header, table, secret, 999999), secret),
        code("TRUNCATED"),
    );
    await assert.rejects(
        decodeIndex(await container(header, table.slice(1), secret), secret),
        code("COUNT"),
    );
    await assert.rejects(
        decodeIndex(
            await container(
                {
                    ...header,
                    shards: [{ ...shards[0], count: 2 }, ...shards.slice(1)],
                },
                table,
                secret,
            ),
            secret,
        ),
        code("COUNT"),
    );
    await assert.rejects(
        decodeIndex(
            await container(
                {
                    ...header,
                    shards: [
                        shards[0],
                        { ...shards[1], ordinal: 0 },
                        ...shards.slice(2),
                    ],
                },
                table,
                secret,
            ),
            secret,
        ),
        code("SHAPE"),
    );
    await assert.rejects(
        decodeIndex(
            await container({ ...header, k: 255 }, table, secret),
            secret,
        ),
        code("SHAPE"),
    );
    await assert.rejects(
        encodeIndex(
            {
                ...input,
                shards: input.shards.map((s, i) =>
                    i ? s : { ...s, partHashes: [] },
                ),
            },
            secret,
        ),
        code("COUNT"),
    );
});

test("12000 hashes fit within 380 KiB plus small header", async () => {
    const input = await fixture(3, 1, [3000, 3000, 3000]);
    const bytes = await encodeIndex(input, await key());
    assert.ok(bytes.length <= 380 * 1024 + 4096, `size: ${bytes.length}`);
    assert.ok(bytes.length >= 12000 * 32);
});
