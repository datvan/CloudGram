import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { CloudGramApi } from "../app.js";
import { Db } from "../db.js";
import { createApiServer } from "../http.js";

const publicKey = (type, options) =>
    generateKeyPairSync(type, options)
        .publicKey.export({ type: "spki", format: "der" })
        .toString("base64");
const rsa = (bits) => publicKey("rsa", { modulusLength: bits });
const blob = {
    v: 1,
    iv: Buffer.alloc(12).toString("base64"),
    ct: Buffer.from("ciphertext").toString("base64"),
};

test("ingest key and token registry HTTP lifecycle", async () => {
    const dir = await mkdtemp(join(process.cwd(), ".ingest-test-"));
    let server;
    try {
        const db = await new Db(dir).open();
        let now = 1000000;
        db.data.users.alice = {
            id: "alice-id",
            username: "alice",
            verifier: {},
        };
        db.data.sessions[createHash("sha256").update("session").digest("hex")] =
            { username: "alice", expiresAt: now + 10000000 };
        const logs = [];
        const api = new CloudGramApi({
            db,
            pepper: "x".repeat(40),
            now: () => now,
        });
        server = createApiServer(api, {
            origin: "https://cg.test",
            log: { log: (line) => logs.push(line) },
        });
        await new Promise((resolve, reject) =>
            server.listen(0, "127.0.0.1", resolve).on("error", reject),
        );
        const base = `http://127.0.0.1:${server.address().port}/api/ingest`;
        async function call(
            method,
            path,
            body,
            {
                cookie = true,
                token,
                origin = "https://cg.test",
                type = "application/json",
            } = {},
        ) {
            const response = await fetch(base + path, {
                method,
                headers: {
                    ...(cookie ? { Cookie: "cg_session=session" } : {}),
                    ...(token ? { Authorization: `Bearer ${token}` } : {}),
                    ...(origin ? { Origin: origin } : {}),
                    ...(method !== "GET" ? { "Content-Type": type } : {}),
                },
                ...(method !== "GET"
                    ? { body: JSON.stringify(body ?? {}) }
                    : {}),
            });
            const text = await response.text();
            return {
                status: response.status,
                body: text ? JSON.parse(text) : null,
            };
        }
        for (const [method, path] of [
            ["GET", "/key"],
            ["PUT", "/key"],
            ["GET", "/tokens"],
            ["POST", "/tokens"],
            ["DELETE", "/tokens/a"],
        ])
            assert.equal(
                (await call(method, path, {}, { cookie: false })).status,
                401,
            );
        assert.equal((await call("GET", "/key")).status, 404);
        assert.equal(
            (await call("POST", "/tokens", { label: "a" })).body.error,
            "ingest_key_missing",
        );
        const good = rsa(3072);
        for (const body of [
            { publicKey: rsa(2048), privateBlob: blob },
            {
                publicKey: publicKey("ec", { namedCurve: "prime256v1" }),
                privateBlob: blob,
            },
            { publicKey: "garbage", privateBlob: blob },
            {
                publicKey: good,
                privateBlob: {
                    ...blob,
                    iv: Buffer.alloc(11).toString("base64"),
                },
            },
            {
                publicKey: good,
                privateBlob: {
                    ...blob,
                    ct: Buffer.alloc(4097).toString("base64"),
                },
            },
            { publicKey: good, privateBlob: blob, extra: 1 },
        ])
            assert.deepEqual(await call("PUT", "/key", body), {
                status: 400,
                body: { error: "ingest_bad_key" },
            });
        assert.equal(
            (
                await call(
                    "PUT",
                    "/key",
                    { publicKey: good, privateBlob: blob },
                    { origin: "https://evil.test" },
                )
            ).status,
            403,
        );
        assert.equal(
            (
                await call(
                    "PUT",
                    "/key",
                    { publicKey: good, privateBlob: blob },
                    { type: "text/plain" },
                )
            ).status,
            415,
        );
        assert.equal(
            (await call("PUT", "/key", { publicKey: good, privateBlob: blob }))
                .status,
            200,
        );
        assert.equal(
            (
                await call("PUT", "/key", {
                    publicKey: good,
                    privateBlob: { ...blob, ct: "YQ==" },
                })
            ).status,
            200,
        );
        assert.deepEqual((await call("GET", "/key")).body, {
            publicKey: good,
            privateBlob: blob,
        });
        assert.deepEqual(
            await call("PUT", "/key", {
                publicKey: rsa(3072),
                privateBlob: blob,
            }),
            { status: 409, body: { error: "ingest_key_exists" } },
        );
        for (const label of ["", " ", "x".repeat(61)])
            assert.equal(
                (await call("POST", "/tokens", { label })).status,
                400,
            );
        const created = (await call("POST", "/tokens", { label: "  client  " }))
            .body;
        assert.equal(created.label, "client");
        assert.match(created.token, /^cgi_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
        const secret = created.token.slice(17);
        assert.equal(
            (await readFile(join(dir, "db.json"), "utf8")).includes(secret),
            false,
        );
        const listing = (await call("GET", "/tokens")).body;
        assert.deepEqual(listing, [
            {
                id: created.id,
                label: "client",
                createdAt: now,
                lastUsedAt: null,
            },
        ]);
        assert.equal(JSON.stringify(listing).includes(secret), false);
        assert.equal(JSON.stringify(listing).includes("hash"), false);
        for (let i = 0; i < 4; i++)
            assert.equal(
                (await call("POST", "/tokens", { label: `client ${i}` }))
                    .status,
                200,
            );
        assert.equal(
            (await call("POST", "/tokens", { label: "extra" })).body.error,
            "too_many_tokens",
        );
        const access = { cookie: false, token: created.token, origin: null };
        const result = await call("GET", "/pubkey", null, access);
        assert.deepEqual(result, {
            status: 200,
            body: {
                publicKey: good,
                keyId: createHash("sha256")
                    .update(Buffer.from(good, "base64"))
                    .digest("hex")
                    .slice(0, 16),
                maxEncryptedBytes: 2097152000,
            },
        });
        assert.equal((await call("GET", "/tokens")).body[0].lastUsedAt, now);
        now += 59999;
        await call("GET", "/pubkey", null, access);
        assert.equal(
            (await call("GET", "/tokens")).body[0].lastUsedAt,
            now - 59999,
        );
        now++;
        await call("GET", "/pubkey", null, access);
        assert.equal((await call("GET", "/tokens")).body[0].lastUsedAt, now);
        const wrong = await call("GET", "/pubkey", null, {
            ...access,
            token: `cgi_${created.id}_${"A".repeat(43)}`,
        });
        const unknown = await call("GET", "/pubkey", null, {
            ...access,
            token: `cgi_ffffffffffff_${"A".repeat(43)}`,
        });
        assert.equal(wrong.status, 401);
        assert.deepEqual(unknown, wrong);
        const reopened = await new Db(dir).open();
        assert.equal(reopened.data.users.alice.ingest.publicKey, good);
        assert.equal(
            reopened.data.users.alice.ingest.tokens[0].lastUsedAt,
            now,
        );
        assert.equal(
            (await call("DELETE", `/tokens/${created.id}`)).status,
            204,
        );
        assert.equal(
            (await call("DELETE", `/tokens/${created.id}`)).status,
            404,
        );
        assert.deepEqual(await call("GET", "/pubkey", null, access), wrong);
        assert.equal(logs.join("\n").includes(created.token), false);
        assert.equal(logs.join("\n").includes(secret), false);
    } finally {
        if (server) await new Promise((resolve) => server.close(resolve));
        await rm(dir, { recursive: true, force: true });
    }
});
