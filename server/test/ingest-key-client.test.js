import { test } from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";

Object.defineProperty(globalThis, "crypto", {
    value: webcrypto,
    configurable: true,
});
const data = (s) =>
    `data:text/javascript;base64,${Buffer.from(s).toString("base64")}`;
const root = new URL("../../src/services/", import.meta.url);
const cryptoUrl = data(await readFile(new URL("crypto.js", root), "utf8"));
const apiUrl = data(await readFile(new URL("api.js", root), "utf8"));
const source = (await readFile(new URL("ingestKey.js", root), "utf8"))
    .replace('"./api"', JSON.stringify(apiUrl))
    .replace('"./crypto"', JSON.stringify(cryptoUrl));
const keys = await import(data(source));
const { api } = await import(apiUrl);
const dek = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
);
const wrongDek = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
);
const missing = () =>
    Object.assign(new Error(), { status: 404, code: "ingest_key_missing" });
let stored;
let puts = 0;
const client = {
    async ingestGetKey() {
        if (!stored) throw missing();
        return stored;
    },
    async ingestPutKey(body) {
        puts++;
        stored = body;
    },
};

test("first open registers a valid key and decrypts a file key; reopen unwraps without PUT", async () => {
    keys.clearIngestKey();
    await keys.ensureIngestKey(dek, client);
    assert.equal(keys.getIngestKeyState(), "ready");
    assert.equal(puts, 1);
    assert.deepEqual(Object.keys(stored).sort(), ["privateBlob", "publicKey"]);
    assert.deepEqual(Object.keys(stored.privateBlob).sort(), ["ct", "iv", "v"]);
    assert.equal(stored.privateBlob.v, 1);
    assert.equal(Buffer.from(stored.privateBlob.iv, "base64").length, 12);
    assert.ok(Buffer.from(stored.privateBlob.ct, "base64").length <= 4096);
    const publicKey = await crypto.subtle.importKey(
        "spki",
        Buffer.from(stored.publicKey, "base64"),
        { name: "RSA-OAEP", hash: "SHA-256" },
        true,
        ["encrypt"],
    );
    assert.equal(publicKey.algorithm.modulusLength, 3072);
    assert.deepEqual([...publicKey.algorithm.publicExponent], [1, 0, 1]);
    assert.equal(keys.getIngestPublicKeyB64(), stored.publicKey);
    assert.equal(keys.getIngestPrivateKey().extractable, false);
    await assert.rejects(
        crypto.subtle.exportKey("pkcs8", keys.getIngestPrivateKey()),
    );
    const json = JSON.stringify({
        v: 1,
        key: "file-key",
        nonce: "nonce",
        chunk: 524288,
        size: 42,
    });
    const sealed = await crypto.subtle.encrypt(
        { name: "RSA-OAEP" },
        publicKey,
        new TextEncoder().encode(json),
    );
    assert.equal(
        new TextDecoder().decode(
            await crypto.subtle.decrypt(
                { name: "RSA-OAEP" },
                keys.getIngestPrivateKey(),
                sealed,
            ),
        ),
        json,
    );
    keys.clearIngestKey();
    await keys.ensureIngestKey(dek, client);
    assert.equal(keys.getIngestKeyState(), "ready");
    assert.equal(puts, 1);
    assert.equal(
        new TextDecoder().decode(
            await crypto.subtle.decrypt(
                { name: "RSA-OAEP" },
                keys.getIngestPrivateKey(),
                sealed,
            ),
        ),
        json,
    );
});

test("wrong DEK fails without throwing", async () => {
    keys.clearIngestKey();
    await keys.ensureIngestKey(wrongDek, client);
    assert.equal(keys.getIngestKeyState(), "error");
    assert.equal(keys.getIngestPrivateKey(), null);
});

test("conflicting registration adopts the winning key", async () => {
    keys.clearIngestKey();
    let gets = 0;
    const race = {
        async ingestGetKey() {
            if (++gets === 1) throw missing();
            return stored;
        },
        async ingestPutKey() {
            throw Object.assign(new Error(), {
                status: 409,
                code: "ingest_key_exists",
            });
        },
    };
    await keys.ensureIngestKey(dek, race);
    assert.equal(gets, 2);
    assert.equal(keys.getIngestKeyState(), "ready");
    assert.equal(keys.getIngestPublicKeyB64(), stored.publicKey);
    const pub = await crypto.subtle.importKey(
        "spki",
        Buffer.from(stored.publicKey, "base64"),
        { name: "RSA-OAEP", hash: "SHA-256" },
        false,
        ["encrypt"],
    );
    const ciphertext = await crypto.subtle.encrypt(
        { name: "RSA-OAEP" },
        pub,
        new Uint8Array([7]),
    );
    assert.deepEqual(
        new Uint8Array(
            await crypto.subtle.decrypt(
                { name: "RSA-OAEP" },
                keys.getIngestPrivateKey(),
                ciphertext,
            ),
        ),
        new Uint8Array([7]),
    );
});

test("offline error is retried on next open", async () => {
    keys.clearIngestKey();
    await keys.ensureIngestKey(dek, {
        async ingestGetKey() {
            throw Object.assign(new Error(), { status: 0, code: "offline" });
        },
    });
    assert.equal(keys.getIngestKeyState(), "error");
    await keys.ensureIngestKey(dek, client);
    assert.equal(keys.getIngestKeyState(), "ready");
});

test("concurrent opens share one registration", async () => {
    keys.clearIngestKey();
    let registrations = 0;
    const fresh = {
        async ingestGetKey() {
            throw missing();
        },
        async ingestPutKey() {
            registrations++;
        },
    };
    const first = keys.ensureIngestKey(dek, fresh);
    assert.equal(keys.ensureIngestKey(dek, fresh), first);
    await first;
    assert.equal(registrations, 1);
    assert.equal(keys.getIngestKeyState(), "ready");
});

test("clearing during an open prevents stale key restoration", async () => {
    keys.clearIngestKey();
    let release;
    const pending = keys.ensureIngestKey(dek, {
        ingestGetKey: () =>
            new Promise((resolve) => {
                release = resolve;
            }),
    });
    keys.clearIngestKey();
    release(stored);
    await pending;
    assert.equal(keys.getIngestPrivateKey(), null);
    assert.equal(keys.getIngestPublicKeyB64(), null);
    assert.equal(keys.getIngestKeyState(), "pending");
});

test("ingest session routes encode ids and accept empty 204 responses", async () => {
    const original = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (path, options) => {
        calls.push([
            path,
            options.method,
            options.body && JSON.parse(options.body),
        ]);
        return new Response(null, { status: 204 });
    };
    try {
        await api.ingestGetKey();
        await api.ingestPutKey({ publicKey: "pub", privateBlob: {} });
        await api.ingestCreateToken("label");
        await api.ingestListTokens();
        await api.ingestRevokeToken("a/b");
        await api.ingestListPending();
        await api.ingestAck("a/b");
        await api.ingestRemovePending("a/b");
        assert.deepEqual(calls, [
            ["/api/ingest/key", "GET", undefined],
            ["/api/ingest/key", "PUT", { publicKey: "pub", privateBlob: {} }],
            ["/api/ingest/tokens", "POST", { label: "label" }],
            ["/api/ingest/tokens", "GET", undefined],
            ["/api/ingest/tokens/a%2Fb", "DELETE", {}],
            ["/api/ingest/pending", "GET", undefined],
            ["/api/ingest/pending/a%2Fb/ack", "POST", {}],
            ["/api/ingest/pending/a%2Fb", "DELETE", {}],
        ]);
    } finally {
        globalThis.fetch = original;
    }
});
