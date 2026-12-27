/**
 * Share links end to end: encrypt in "the browser", upload in chunks, read it
 * back anonymously, then expire and revoke.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CloudGramApi } from "../app.js";
import { Db } from "../db.js";
import { createApiServer } from "../http.js";
import { LEGACY_SHARE_CHUNK, SHARE_CHUNK } from "../shares.js";
import { Owners } from "../owners.js";
import { TelegramProxy } from "../tg-proxy.js";
import * as vault from "../../src/services/crypto.js";
import * as fc from "../../src/services/fileCrypto.js";
import * as sc from "../../src/services/shareCrypto.js";
import {
    createShareReader,
    shareMediaKind,
} from "../../src/services/shareStream.js";

const ORIGIN = "https://cg.test";
const DAY = 24 * 60 * 60 * 1000;
let dir, api, server, base;
let clock = Date.now();

before(async () => {
    dir = await mkdtemp(join(tmpdir(), "cg-shares-"));
    const db = await new Db(dir).open();
    api = new CloudGramApi({
        db,
        pepper: "x".repeat(40),
        now: () => clock,
        shareQuota: 3 * SHARE_CHUNK,
    });
    server = createApiServer(api, {
        origin: ORIGIN,
        secureCookies: false,
        log: { error() {} },
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
});

let cookie = "";
async function call(method, path, body) {
    const res = await fetch(base + path, {
        method,
        headers: {
            ...(body ? { "Content-Type": "application/json" } : {}),
            ...(cookie ? { Cookie: cookie } : {}),
            Origin: ORIGIN,
        },
        body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.getSetCookie();
    if (set.length) cookie = set[0].split(";")[0];
    return { status: res.status, body: await res.json() };
}

function putChunk(id, index, bytes, headers = {}) {
    return fetch(`${base}/api/shares/${id}/chunks/${index}`, {
        method: "PUT",
        headers: {
            "Content-Type": "application/octet-stream",
            Cookie: cookie,
            Origin: ORIGIN,
            ...headers,
        },
        body: bytes,
    });
}

async function signUp() {
    const token = await api.issueSetup("sharer");
    const kdf = { ...vault.newKdf(), iterations: 600_000 };
    const { loginKey, kek } = await vault.deriveKeys("long password!", kdf);
    const { wrappedDek } = await vault.createDek(kek);
    const res = await call("POST", "/api/auth/setup", {
        token,
        kdf,
        loginKey,
        wrappedDek,
        remember: true,
    });
    assert.equal(res.status, 200);
}

// the clock jumps further than a login lasts
async function signIn() {
    const pre = await call("POST", "/api/auth/prelogin", {
        username: "sharer",
    });
    const { loginKey } = await vault.deriveKeys("long password!", pre.body.kdf);
    const res = await call("POST", "/api/auth/login", {
        username: "sharer",
        loginKey,
        remember: true,
    });
    assert.equal(res.status, 200);
}

/** Share `plain` the way the browser does; returns id and secret. */
async function share(plain, days) {
    const { key, secret } = await sc.newShareKey();
    const meta = await sc.encryptMeta(key, {
        name: "a.bin",
        mime: "application/octet-stream",
        size: plain.length,
    });
    const created = await call("POST", "/api/shares", {
        bytes: plain.length,
        days,
        meta,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const { id, chunks, chunkSize } = created.body;
    for (let i = 0; i < chunks; i += 1) {
        const part = plain.subarray(i * chunkSize, (i + 1) * chunkSize);
        const res = await putChunk(id, i, await sc.encryptChunk(key, i, part));
        assert.equal(res.status, 200);
    }
    return { id, secret, chunks };
}

/** Read a share the way the public page does, with no cookie. */
async function fetchShare(id, secret) {
    const res = await fetch(`${base}/api/s/${id}`);
    if (res.status !== 200) return { status: res.status };
    const info = await res.json();
    const key = await sc.importShareKey(secret);
    const meta = await sc.decryptMeta(key, info.meta);
    const parts = [];
    for (let i = 0; i < info.chunks; i += 1) {
        const chunk = await fetch(`${base}/api/s/${id}/${i}`);
        const bytes = new Uint8Array(await chunk.arrayBuffer());
        parts.push(await sc.decryptChunk(key, i, bytes));
    }
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
        out.set(p, at);
        at += p.length;
    }
    return { status: 200, meta, bytes: out, info };
}

test("a shared file round-trips through chunks, then expires", async () => {
    await signUp();
    const plain = new Uint8Array(SHARE_CHUNK + 1000).map((_, i) => i % 253);
    const { id, secret, chunks } = await share(plain, 7);
    assert.equal(chunks, 2);

    // not visible until every chunk is in and it is marked complete
    assert.equal((await fetch(`${base}/api/s/${id}`)).status, 404);
    const done = await call("POST", `/api/shares/${id}/complete`, {});
    assert.equal(done.status, 200);

    const got = await fetchShare(id, secret);
    assert.equal(got.meta.name, "a.bin");
    assert.equal(got.meta.size, plain.length);
    assert.deepEqual(got.bytes, plain);
    assert.equal(got.info.expiresAt, clock + 7 * DAY);

    // a chunk served under another index does not decrypt
    const key = await sc.importShareKey(secret);
    const first = new Uint8Array(
        await (await fetch(`${base}/api/s/${id}/0`)).arrayBuffer(),
    );
    await assert.rejects(sc.decryptChunk(key, 1, first));

    // expiry hides it at once and the sweep deletes the bytes
    clock += 7 * DAY + 1;
    assert.equal((await fetchShare(id, secret)).status, 404);
    await api.sweep();
    assert.deepEqual(await readdir(join(dir, "shares")), []);
    await signIn();
    assert.equal((await call("GET", "/api/shares")).body.shares.length, 0);
});

test("forever links stay; revoking deletes them", async () => {
    const plain = new Uint8Array(500).fill(7);
    const { id, secret } = await share(plain, null);
    await call("POST", `/api/shares/${id}/complete`, {});
    clock += 3000 * DAY;
    await api.sweep();
    const got = await fetchShare(id, secret);
    assert.equal(got.info.expiresAt, null);
    assert.deepEqual(got.bytes, plain);

    await signIn();
    const list = await call("GET", "/api/shares");
    assert.equal(list.body.shares[0].id, id);

    assert.equal((await call("DELETE", `/api/shares/${id}`, {})).status, 200);
    assert.equal((await fetch(`${base}/api/s/${id}`)).status, 404);
    assert.deepEqual(await readdir(join(dir, "shares")), []);
});

test("uploads need the owner, the origin, bytes and quota", async () => {
    const plain = new Uint8Array(100);
    const { key } = await sc.newShareKey();
    const meta = await sc.encryptMeta(key, { name: "x", size: 100 });
    const { body } = await call("POST", "/api/shares", {
        bytes: 100,
        days: 1,
        meta,
    });
    const chunk = await sc.encryptChunk(key, 0, plain);

    assert.equal(
        (await putChunk(body.id, 0, chunk, { Origin: "https://evil.test" }))
            .status,
        403,
    );
    assert.equal(
        (await putChunk(body.id, 0, chunk, { "Content-Type": "text/plain" }))
            .status,
        415,
    );
    assert.equal((await putChunk(body.id, 5, chunk)).status, 400);
    assert.equal(
        (await putChunk(body.id, 0, chunk, { Cookie: "" })).status,
        401,
    );

    const missing = await call("POST", `/api/shares/${body.id}/complete`, {});
    assert.equal(missing.body.error, "chunk_missing");

    const over = await call("POST", "/api/shares", {
        bytes: 3 * SHARE_CHUNK,
        days: 1,
        meta,
    });
    assert.equal(over.body.error, "share_quota");
    const badDays = await call("POST", "/api/shares", {
        bytes: 1,
        days: 0,
        meta,
    });
    assert.equal(badDays.body.error, "bad_expiry");

    // unfinished uploads are swept after a day
    clock += DAY + 1;
    await api.sweep();
    await signIn();
    assert.equal((await call("GET", "/api/shares")).body.shares.length, 0);
});

test("direct upload uses X-Share-Key without cookie and revokes on complete and logout", async () => {
    await signIn();
    const plain = new Uint8Array(4096).map((_, i) => (i * 13) % 251);
    const { key, secret } = await sc.newShareKey();
    const meta = await sc.encryptMeta(key, {
        name: "clip.mp4",
        mime: "video/mp4",
        size: plain.length,
    });
    const created = await call("POST", "/api/shares", {
        bytes: plain.length,
        days: 7,
        meta,
    });
    assert.equal(created.status, 200);
    const { id, uploadKey } = created.body;
    assert.ok(typeof uploadKey === "string" && uploadKey.length >= 24);

    const sealed = await sc.encryptChunk(key, 0, plain);
    // wrong key rejected
    assert.equal(
        (
            await putChunk(id, 0, sealed, {
                Cookie: "",
                "X-Share-Key": "wrong-key",
            })
        ).status,
        404,
    );
    // valid key succeeds without cookie
    assert.equal(
        (
            await putChunk(id, 0, sealed, {
                Cookie: "",
                "X-Share-Key": uploadKey,
            })
        ).status,
        200,
    );
    assert.equal(
        (await call("POST", `/api/shares/${id}/complete`, {})).status,
        200,
    );
    // uploadKey revoked after complete
    assert.equal(
        (
            await putChunk(id, 0, sealed, {
                Cookie: "",
                "X-Share-Key": uploadKey,
            })
        ).status,
        404,
    );

    // reader streams and downloads copy share
    const info = await (await fetch(`${base}/api/s/${id}`)).json();
    assert.equal(info.mode, "copy");
    assert.equal(info.chunkSize, SHARE_CHUNK);
    const reader = createShareReader({
        id,
        info,
        key: await sc.importShareKey(secret),
        meta: await sc.decryptMeta(await sc.importShareKey(secret), info.meta),
        fetchChunk: async (sid, index) =>
            new Uint8Array(
                await (
                    await fetch(`${base}/api/s/${sid}/${index}`)
                ).arrayBuffer(),
            ),
    });
    const partial = await reader.readRange(100, 599);
    assert.deepEqual(partial.bytes, plain.subarray(100, 600));
    const blob = await reader.download();
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), plain);

    // logout revokes in-flight upload keys
    const second = await call("POST", "/api/shares", {
        bytes: plain.length,
        days: 1,
        meta,
    });
    assert.equal(second.status, 200);
    await call("POST", "/api/auth/logout", {});
    assert.equal(
        (
            await putChunk(second.body.id, 0, sealed, {
                Cookie: "",
                "X-Share-Key": second.body.uploadKey,
            })
        ).status,
        404,
    );
    await signIn();
    await call("DELETE", `/api/shares/${id}`, {});
    await call("DELETE", `/api/shares/${second.body.id}`, {});
});

test("legacy 8 MiB share records stay readable without mode or chunkSize fields", async () => {
    await signIn();
    const plain = new Uint8Array(1024).fill(9);
    const { key, secret } = await sc.newShareKey();
    const meta = await sc.encryptMeta(key, {
        name: "old.bin",
        mime: "application/octet-stream",
        size: plain.length,
    });
    const created = await call("POST", "/api/shares", {
        bytes: plain.length,
        days: null,
        meta,
    });
    const { id } = created.body;
    await putChunk(id, 0, await sc.encryptChunk(key, 0, plain));
    await call("POST", `/api/shares/${id}/complete`, {});
    // Simulate a record written before mode/chunkSize were stored
    delete api.db.data.shares[id].mode;
    delete api.db.data.shares[id].chunkSize;
    const res = await fetch(`${base}/api/s/${id}`);
    const info = await res.json();
    assert.equal(info.mode, "copy");
    assert.equal(info.chunkSize, LEGACY_SHARE_CHUNK);
    const got = await fetchShare(id, secret);
    assert.deepEqual(got.bytes, plain);
    await call("DELETE", `/api/shares/${id}`, {});
});

test("forward shares claim tagged encrypted copies with zero disk quota, stream ranges, and delete copies on revoke", async () => {
    const pDir = await mkdtemp(join(tmpdir(), "cg-forward-shares-"));
    const pDb = await new Db(pDir).open();
    const owners = await new Owners(pDir).open();
    const stored = new Map();
    const deletedIds = [];
    const tagged = new Map();
    const tgx = new TelegramProxy({
        owners,
        telegram: {
            getMe: async () => ({ id: 555001, username: "cloudgram_relay" }),
            savePart: async () => true,
            send: async () => {
                throw new Error("unused");
            },
            getMessages: async (ids) =>
                ids.map((id) =>
                    stored.has(id)
                        ? {
                              id,
                              document: {
                                  id,
                                  accessHash: 0,
                                  fileReference: Buffer.alloc(0),
                                  size: stored.get(id).length,
                                  mimeType: "video/mp4",
                                  attributes: [],
                              },
                          }
                        : null,
                ),
            getFile: async (doc, offset, limit) =>
                stored.get(doc.id).subarray(offset, offset + limit),
            deleteMessages: async (ids) => {
                deletedIds.push(...ids);
                for (const id of ids) stored.delete(id);
            },
            claimTagged: async (token, expectedSizes) => {
                const items = tagged.get(token);
                if (!items || items.length !== expectedSizes.length)
                    throw new Error("missing");
                return items.map((item, i) => {
                    assert.equal(item.size, expectedSizes[i]);
                    return { id: item.id, size: item.size };
                });
            },
        },
    });
    let pClock = Date.now();
    const pApi = new CloudGramApi({
        db: pDb,
        pepper: "y".repeat(40),
        now: () => pClock,
        shareQuota: 100, // tiny disk quota: forward shares must still work (0 disk bytes)
        tgx,
        owners,
    });
    const pServer = createApiServer(pApi, {
        origin: ORIGIN,
        secureCookies: false,
        log: { error() {} },
    });
    await new Promise((resolve) => pServer.listen(0, "127.0.0.1", resolve));
    const pBase = `http://127.0.0.1:${pServer.address().port}`;
    let pCookie = "";
    const pCall = async (method, path, body) => {
        const res = await fetch(pBase + path, {
            method,
            headers: {
                ...(body ? { "Content-Type": "application/json" } : {}),
                ...(pCookie ? { Cookie: pCookie } : {}),
                Origin: ORIGIN,
            },
            body: body ? JSON.stringify(body) : undefined,
        });
        const set = res.headers.getSetCookie();
        if (set.length) pCookie = set[0].split(";")[0];
        return { status: res.status, body: await res.json() };
    };

    try {
        const token = await pApi.issueSetup("alice");
        const kdf = { ...vault.newKdf(), iterations: 600_000 };
        const { loginKey, kek } = await vault.deriveKeys("long password!", kdf);
        const { wrappedDek } = await vault.createDek(kek);
        await pCall("POST", "/api/auth/setup", {
            token,
            kdf,
            loginKey,
            wrappedDek,
            remember: true,
        });

        async function sealSlice(plain) {
            const enc = { ...fc.newFileKey(), size: plain.length };
            const k = await fc.importFileKey(enc);
            const count = fc.chunkCount(plain.length);
            const out = new Uint8Array(fc.encryptedSize(plain.length));
            let at = 0;
            for (let i = 0; i < count; i += 1) {
                const chunk = plain.subarray(
                    i * fc.CHUNK,
                    Math.min(plain.length, (i + 1) * fc.CHUNK),
                );
                const c = await fc.encryptChunk(
                    k,
                    enc,
                    i,
                    chunk,
                    i === count - 1,
                );
                out.set(c, at);
                at += c.length;
            }
            return { enc, cipher: Buffer.from(out) };
        }
        const plain0 = new Uint8Array(600 * 1024).map((_, i) => (i * 7) % 251);
        const plain1 = new Uint8Array(120 * 1024).map(
            (_, i) => (i * 11 + 3) % 251,
        );
        const fullPlain = new Uint8Array(plain0.length + plain1.length);
        fullPlain.set(plain0, 0);
        fullPlain.set(plain1, plain0.length);

        const s0 = await sealSlice(plain0);
        const s1 = await sealSlice(plain1);
        const { key, secret } = await sc.newShareKey();
        const meta = await sc.encryptMeta(key, {
            name: "movie.mp4",
            mime: "video/mp4",
            size: fullPlain.length,
            parts: [
                {
                    size: plain0.length,
                    cipherSize: s0.cipher.length,
                    enc: s0.enc,
                },
                {
                    size: plain1.length,
                    cipherSize: s1.cipher.length,
                    enc: s1.enc,
                },
            ],
        });

        // Cách 1 (mode: "proxy") is reverted and rejected
        const oldProxy = await pCall("POST", "/api/shares", {
            mode: "proxy",
            bytes: fullPlain.length,
            days: 7,
            meta,
            sources: [{ id: 101, size: s0.cipher.length }],
        });
        assert.equal(oldProxy.status, 400);
        assert.equal(oldProxy.body.error, "bad_mode");

        // Init forward grant
        const init = await pCall("POST", "/api/shares/forward/init", {});
        assert.equal(init.status, 200);
        assert.equal(init.body.target.id, "555001");
        assert.equal(init.body.target.username, "cloudgram_relay");
        const fwdToken = init.body.token;

        // Invalid token rejected
        const badTok = await pCall("POST", "/api/shares", {
            mode: "forward",
            token: "bogus",
            bytes: fullPlain.length,
            days: 7,
            meta,
            expectedSizes: [s0.cipher.length, s1.cipher.length],
        });
        assert.equal(badTok.status, 400);
        assert.equal(badTok.body.error, "bad_token");

        // Simulate Telegram internal copy landing on relay account
        stored.set(201, s0.cipher);
        stored.set(202, s1.cipher);
        tagged.set(fwdToken, [
            { id: 201, size: s0.cipher.length },
            { id: 202, size: s1.cipher.length },
        ]);

        // Claim forwarded encrypted split file with 0 VPS disk quota
        const created = await pCall("POST", "/api/shares", {
            mode: "forward",
            token: fwdToken,
            bytes: fullPlain.length,
            days: 7,
            meta,
            expectedSizes: [s0.cipher.length, s1.cipher.length],
        });
        assert.equal(created.status, 200);
        assert.equal(created.body.mode, "forward");
        assert.equal(created.body.complete, true);
        const shareId = created.body.id;

        // Token is one-time only
        const replay = await pCall("POST", "/api/shares", {
            mode: "forward",
            token: fwdToken,
            bytes: fullPlain.length,
            days: 7,
            meta,
            expectedSizes: [s0.cipher.length, s1.cipher.length],
        });
        assert.equal(replay.status, 400);
        assert.equal(replay.body.error, "bad_token");

        // Public meta hides message IDs
        const info = await (await fetch(`${pBase}/api/s/${shareId}`)).json();
        assert.equal(info.mode, "forward");
        assert.deepEqual(info.sources, [
            { size: s0.cipher.length },
            { size: s1.cipher.length },
        ]);
        assert.equal("id" in info.sources[0], false);

        // Stream range across slice boundary & full download
        const decodedMeta = await sc.decryptMeta(
            await sc.importShareKey(secret),
            info.meta,
        );
        assert.equal(shareMediaKind(decodedMeta), "video");
        const reader = createShareReader({
            id: shareId,
            info,
            key: await sc.importShareKey(secret),
            meta: decodedMeta,
            fetchSlice: async (sid, slice, offset, limit) => {
                const r = await fetch(
                    `${pBase}/api/s/${sid}/slice/${slice}?offset=${offset}&limit=${limit}`,
                );
                assert.equal(r.status, 200);
                return new Uint8Array(await r.arrayBuffer());
            },
        });
        const crossStart = 590 * 1024;
        const crossEnd = 620 * 1024 - 1;
        const cross = await reader.readRange(crossStart, crossEnd);
        assert.deepEqual(
            cross.bytes,
            fullPlain.subarray(crossStart, crossEnd + 1),
        );
        const blob = await reader.download();
        assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), fullPlain);

        // Public meta records view count, IP, and CF-IPCountry (slice reads do not inflate views)
        await fetch(`${pBase}/api/s/${shareId}`, {
            headers: { "CF-Connecting-IP": "1.2.3.4", "CF-IPCountry": "VN" },
        });
        await fetch(`${pBase}/api/s/${shareId}`, {
            headers: { "CF-Connecting-IP": "5.6.7.8", "CF-IPCountry": "us" },
        });
        await fetch(`${pBase}/api/s/${shareId}`, {
            headers: { "CF-Connecting-IP": "1.2.3.4", "CF-IPCountry": "VN" },
        });
        const listed = await pCall("GET", "/api/shares");
        assert.equal(listed.status, 200);
        const item = listed.body.shares.find((s) => s.id === shareId);
        // 1 initial fetch above + 3 fetches with CF headers = 4 total views
        assert.equal(item.views, 4);
        assert.equal(item.access[0].ip, "1.2.3.4");
        assert.equal(item.access[0].country, "VN");
        assert.equal(item.access[0].views, 2);
        assert.equal(item.access[1].ip, "5.6.7.8");
        assert.equal(item.access[1].country, "US");
        assert.equal(item.access[1].views, 1);

        // Revoking a forward share deletes the forwarded copies from Telegram
        assert.equal(
            (await pCall("DELETE", `/api/shares/${shareId}`, {})).status,
            200,
        );
        assert.deepEqual(deletedIds.sort(), [201, 202]);
        assert.equal(
            (await fetch(`${pBase}/api/s/${shareId}/slice/0?offset=0&limit=16`))
                .status,
            404,
        );
    } finally {
        pServer.close();
        await rm(pDir, { recursive: true, force: true });
    }
});

test("POST /api/ingest/shares creates a permanent share without deleting original file on revoke", async () => {
    const pDir = await mkdtemp(join(tmpdir(), "cg-ingest-shares-"));
    const pDb = await new Db(pDir).open();
    const owners = await new Owners(pDir).open();
    const stored = new Map();
    const deletedIds = [];
    const tgx = new TelegramProxy({
        owners,
        telegram: {
            getMe: async () => ({ id: 555001, username: "cloudgram_relay" }),
            savePart: async () => true,
            send: async () => {
                throw new Error("unused");
            },
            getMessages: async (ids) =>
                ids.map((id) =>
                    stored.has(id)
                        ? {
                              id,
                              document: {
                                  id,
                                  accessHash: 0,
                                  fileReference: Buffer.alloc(0),
                                  size: stored.get(id).length,
                                  mimeType: "video/mp4",
                                  attributes: [],
                              },
                          }
                        : null,
                ),
            getFile: async (doc, offset, limit) =>
                stored.get(doc.id).subarray(offset, offset + limit),
            deleteMessages: async (ids) => {
                deletedIds.push(...ids);
            },
        },
    });
    const pApi = new CloudGramApi({
        db: pDb,
        pepper: "y".repeat(40),
        siteOrigin: ORIGIN,
        tgx,
        owners,
    });
    const pServer = createApiServer(pApi, {
        origin: ORIGIN,
        secureCookies: false,
        log: { error() {} },
    });
    await new Promise((resolve) => pServer.listen(0, "127.0.0.1", resolve));
    const pBase = `http://127.0.0.1:${pServer.address().port}`;
    let pCookie = "";
    const pCall = async (method, path, body, extraHeaders = {}) => {
        const res = await fetch(pBase + path, {
            method,
            headers: {
                ...(body ? { "Content-Type": "application/json" } : {}),
                ...(pCookie ? { Cookie: pCookie } : {}),
                Origin: ORIGIN,
                ...extraHeaders,
            },
            body: body ? JSON.stringify(body) : undefined,
        });
        const set = res.headers.getSetCookie();
        if (set.length) pCookie = set[0].split(";")[0];
        return { status: res.status, body: await res.json() };
    };

    try {
        const setupTok = await pApi.issueSetup("alice");
        const kdf = { ...vault.newKdf(), iterations: 600_000 };
        const { loginKey, kek } = await vault.deriveKeys("long password!", kdf);
        const { wrappedDek } = await vault.createDek(kek);
        await pCall("POST", "/api/auth/setup", {
            token: setupTok,
            kdf,
            loginKey,
            wrappedDek,
            remember: true,
        });
        const alice = pDb.data.users.alice;
        const { createHash, randomBytes } = await import("node:crypto");
        const secretPart = randomBytes(32).toString("base64url");
        const tokenId = "aabbccddeeff";
        const bearer = `cgi_${tokenId}_${secretPart}`;
        alice.ingest = {
            publicKey: "k",
            keyId: "kid",
            privateBlob: { v: 1, iv: "a", ct: "b" },
            createdAt: Date.now(),
            tokens: [
                {
                    id: tokenId,
                    label: "gateway",
                    hash: createHash("sha256").update(secretPart).digest("hex"),
                    createdAt: Date.now(),
                    lastUsedAt: null,
                },
            ],
            pending: [{ id: "pend1", messageId: 707 }],
        };
        await pDb.save();

        const plain = new Uint8Array(4096).map((_, i) => (i * 19) % 251);
        const enc = { ...fc.newFileKey(), size: plain.length };
        const fKey = await fc.importFileKey(enc);
        const cipher = Buffer.from(
            await fc.encryptChunk(fKey, enc, 0, plain, true),
        );
        stored.set(707, cipher);
        await owners.add(alice.id, 707);

        const { key, secret } = await sc.newShareKey();
        const meta = await sc.encryptMeta(key, {
            name: "translated.mp4",
            mime: "video/mp4",
            size: plain.length,
            parts: [{ size: plain.length, cipherSize: cipher.length, enc }],
        });

        const res = await fetch(`${pBase}/api/ingest/shares`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${bearer}`,
            },
            body: JSON.stringify({
                pendingId: "pend1",
                messageId: 707,
                bytes: plain.length,
                encryptedSize: cipher.length,
                days: null,
                meta,
            }),
        });
        const created = await res.json();
        assert.equal(res.status, 200);
        assert.equal(created.origin, ORIGIN);
        assert.equal(created.expiresAt, null);
        assert.equal(alice.ingest.pending[0].shareId, created.id);

        // Public reader decodes & downloads the permanent ingest share
        const info = await (
            await fetch(`${pBase}/api/s/${created.id}`, {
                headers: {
                    "CF-Connecting-IP": "9.9.9.9",
                    "CF-IPCountry": "SG",
                },
            })
        ).json();
        assert.equal(info.mode, "ingest");
        assert.equal(info.expiresAt, null);
        const reader = createShareReader({
            id: created.id,
            info,
            key: await sc.importShareKey(secret),
            meta: await sc.decryptMeta(
                await sc.importShareKey(secret),
                info.meta,
            ),
            fetchSlice: async (sid, slice, offset, limit) =>
                new Uint8Array(
                    await (
                        await fetch(
                            `${pBase}/api/s/${sid}/slice/${slice}?offset=${offset}&limit=${limit}`,
                        )
                    ).arrayBuffer(),
                ),
        });
        const blob = await reader.download();
        assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), plain);

        // Revoking an ingest share removes the share link but NEVER deletes the Drive file message
        assert.equal(
            (await pCall("DELETE", `/api/shares/${created.id}`, {})).status,
            200,
        );
        assert.deepEqual(deletedIds, []);
    } finally {
        pServer.close();
        await rm(pDir, { recursive: true, force: true });
    }
});
