import { decryptBytes, encryptBytes, fromBase64, toBase64 } from "./crypto.js";
import { ALG, combineParts, hashPart } from "../utils/sliceIntegrity.js";

const MAGIC = new TextEncoder().encode("CGR1");
const LABEL = "CGR1\u0001";
const PART_SIZE = 524288;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export class RecoveryIndexError extends Error {
    constructor(code) {
        super(`Recovery index: ${code}`);
        this.name = "RecoveryIndexError";
        this.code = code;
    }
}

const fail = (code) => {
    throw new RecoveryIndexError(code);
};
export const partCount = (size) => Math.max(1, Math.ceil(size / PART_SIZE));

function validate(header) {
    if (
        !header ||
        typeof header !== "object" ||
        Array.isArray(header) ||
        typeof header.uuid !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
            header.uuid,
        ) ||
        !Number.isInteger(header.k) ||
        header.k < 2 ||
        header.k > 254 ||
        ![1, 2].includes(header.m) ||
        header.k + header.m > 255 ||
        !Number.isSafeInteger(header.shardSize) ||
        header.shardSize < 0 ||
        !Array.isArray(header.shards)
    )
        fail("SHAPE");
    if (header.shards.length !== header.k + header.m) fail("COUNT");
    const seen = new Set();
    for (const shard of header.shards) {
        if (
            !shard ||
            !["data", "parity"].includes(shard.kind) ||
            !Number.isInteger(shard.ordinal) ||
            shard.ordinal < 0 ||
            shard.ordinal >= (shard.kind === "data" ? header.k : header.m) ||
            !Number.isSafeInteger(shard.id) ||
            shard.id <= 0 ||
            !Number.isSafeInteger(shard.size) ||
            shard.size < 0 ||
            shard.size > header.shardSize ||
            (shard.kind === "parity" && shard.size !== header.shardSize) ||
            typeof shard.partsHash !== "string" ||
            !/^[0-9a-f]{64}$/.test(shard.partsHash) ||
            typeof shard.alg !== "string"
        )
            fail("SHAPE");
        const identity = `${shard.kind}:${shard.ordinal}`;
        if (seen.has(identity)) fail("SHAPE");
        seen.add(identity);
        if (
            !Number.isSafeInteger(shard.count) ||
            shard.count !== partCount(shard.size)
        )
            fail("COUNT");
    }
}

export async function encodeIndex(index, key) {
    if (!index || !Array.isArray(index.shards)) fail("SHAPE");
    const header = {
        uuid: index.uuid,
        k: index.k,
        m: index.m,
        shardSize: index.shardSize,
        shards: index.shards.map((s) => ({
            kind: s?.kind,
            ordinal: s?.ordinal,
            id: s?.id,
            size: s?.size,
            partsHash: s?.partsHash,
            alg: s?.alg,
            count: s?.partHashes?.length,
        })),
    };
    validate(header);
    for (const shard of index.shards) {
        if (
            !Array.isArray(shard.partHashes) ||
            !shard.partHashes.every(
                (hash) => hash instanceof Uint8Array && hash.length === 32,
            )
        )
            fail("SHAPE");
    }
    const json = encoder.encode(JSON.stringify(header));
    const tableSize = header.shards.reduce(
        (sum, shard) => sum + shard.count * 32,
        0,
    );
    const plain = new Uint8Array(4 + json.length + tableSize);
    new DataView(plain.buffer).setUint32(0, json.length);
    plain.set(json, 4);
    let offset = 4 + json.length;
    for (const shard of index.shards)
        for (const hash of shard.partHashes) {
            plain.set(hash, offset);
            offset += 32;
        }
    const encrypted = await encryptBytes(key, plain, LABEL);
    const iv = fromBase64(encrypted.iv),
        ct = fromBase64(encrypted.ct);
    const out = new Uint8Array(5 + iv.length + ct.length);
    out.set(MAGIC);
    out[4] = 1;
    out.set(iv, 5);
    out.set(ct, 17);
    return out;
}

export async function decodeIndex(bytes, key) {
    if (!(bytes instanceof Uint8Array)) fail("SHAPE");
    if (bytes.length < 4) fail("TRUNCATED");
    if (!MAGIC.every((byte, i) => bytes[i] === byte)) fail("MAGIC");
    if (bytes.length < 5) fail("TRUNCATED");
    if (bytes[4] !== 1) fail("VERSION");
    if (bytes.length < 33) fail("TRUNCATED");
    let plain;
    try {
        plain = await decryptBytes(
            key,
            {
                iv: toBase64(bytes.subarray(5, 17)),
                ct: toBase64(bytes.subarray(17)),
            },
            LABEL,
        );
    } catch {
        fail("DECRYPT");
    }
    if (plain.length < 4) fail("TRUNCATED");
    const length = new DataView(
        plain.buffer,
        plain.byteOffset,
        plain.byteLength,
    ).getUint32(0);
    if (length > plain.length - 4) fail("TRUNCATED");
    let header;
    try {
        header = JSON.parse(decoder.decode(plain.subarray(4, 4 + length)));
    } catch {
        fail("SHAPE");
    }
    validate(header);
    let offset = 4 + length;
    const expected = header.shards.reduce(
        (sum, shard) => sum + shard.count * 32,
        0,
    );
    if (expected !== plain.length - offset) fail("COUNT");
    const shards = header.shards.map(
        ({ count, kind, ordinal, id, size, partsHash, alg }) => {
            const partHashes = [];
            for (let i = 0; i < count; i += 1) {
                partHashes.push(plain.slice(offset, offset + 32));
                offset += 32;
            }
            return { kind, ordinal, id, size, partsHash, alg, partHashes };
        },
    );
    return {
        uuid: header.uuid,
        k: header.k,
        m: header.m,
        shardSize: header.shardSize,
        shards,
    };
}

export async function indexHash(bytes) {
    return Array.from(await hashPart(bytes), (byte) =>
        byte.toString(16).padStart(2, "0"),
    ).join("");
}

export async function tableTrusted(shard) {
    return (
        shard?.alg === ALG &&
        Array.isArray(shard.partHashes) &&
        shard.partHashes.every(
            (hash) => hash instanceof Uint8Array && hash.length === 32,
        ) &&
        (await combineParts(shard.partHashes)) === shard.partsHash
    );
}
