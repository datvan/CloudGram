import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { CloudGramApi, HttpError } from "../app.js";
import { Db } from "../db.js";
import { createApiServer } from "../http.js";

const hash = (s) => createHash("sha256").update(s).digest("hex");
const secret = "A".repeat(43);
const token = `cgi_123456789abc_${secret}`;
const other = `cgi_abcdef123456_${secret}`;
const sealedKey = Buffer.alloc(384, 7).toString("base64");
const metadata = {
    iv: Buffer.alloc(12).toString("base64"),
    ct: Buffer.alloc(17).toString("base64"),
};
const meta = {
    meta: metadata,
    size: 1,
    encryptedSize: 17,
    sealedKey,
    keyId: "key",
};

async function fixture(t) {
    const dir = await mkdtemp(join(process.cwd(), ".ingest-upload-"));
    const db = await new Db(dir).open();
    let now = 1000000,
        seq = 0;
    const logs = [],
        calls = [];
    const makeUser = (id, tid) => ({
        id,
        username: id,
        verifier: {},
        ingest: {
            publicKey: "public",
            keyId: "key",
            tokens: [{ id: tid, hash: hash(secret), lastUsedAt: null }],
            pending: [],
        },
    });
    db.data.users.alice = makeUser("alice", "123456789abc");
    db.data.users.bob = makeUser("bob", "abcdef123456");
    db.data.sessions[hash("session")] = {
        username: "alice",
        expiresAt: now + 100000000,
    };
    const tgx = {
        async isPremium() {
            return !!this.premium;
        },
        async startUpload(user, body) {
            calls.push(["start", user, body]);
            if (this.error) throw this.error;
            return { uploadId: `upload${++seq}` };
        },
        async putPart(user, id, index, body) {
            calls.push(["part", user, id, index, await body()]);
            return { ok: true };
        },
        async finishUpload(user, id, body) {
            calls.push(["finish", user, id, body]);
            return { message: { id: 123 } };
        },
        async cancelUpload(user, id) {
            calls.push(["cancel", user, id]);
            return { ok: true };
        },
    };
    const api = new CloudGramApi({
        db,
        tgx,
        pepper: "x".repeat(40),
        now: () => now,
    });
    const server = createApiServer(api, {
        origin: "https://cg.test",
        log: { log: (s) => logs.push(s) },
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        await rm(dir, { recursive: true, force: true });
    });
    async function call(
        method,
        path,
        body,
        { bearer = token, cookie = false, origin = null, raw = false } = {},
    ) {
        const response = await fetch(
            `http://127.0.0.1:${server.address().port}/api${path}`,
            {
                method,
                headers: {
                    ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
                    ...(cookie ? { Cookie: "cg_session=session" } : {}),
                    ...(origin ? { Origin: origin } : {}),
                    ...(method !== "GET"
                        ? {
                              "Content-Type": raw
                                  ? "application/octet-stream"
                                  : "application/json",
                          }
                        : {}),
                },
                ...(method !== "GET"
                    ? {
                          body: raw
                              ? body ?? Buffer.alloc(0)
                              : JSON.stringify(body ?? {}),
                      }
                    : {}),
            },
        );
        const text = await response.text();
        return {
            status: response.status,
            body: text ? JSON.parse(text) : null,
        };
    }
    return {
        db,
        dir,
        api,
        tgx,
        calls,
        logs,
        call,
        advance: (ms = 1000) => {
            now += ms;
        },
    };
}

test("token authentication and cookie-less upload routes", async (t) => {
    const f = await fixture(t);
    for (const [method, path, raw] of [
        ["POST", "/ingest/uploads", false],
        ["PUT", "/ingest/uploads/x/0", true],
        ["POST", "/ingest/uploads/x/finish", false],
        ["DELETE", "/ingest/uploads/x", false],
    ]) {
        assert.deepEqual(
            await f.call(method, path, raw ? Buffer.from("x") : meta, {
                bearer: null,
                raw,
            }),
            { status: 401, body: { error: "invalid_ingest_token" } },
        );
    }
    const start = await f.call("POST", "/ingest/uploads", meta);
    assert.equal(start.status, 200);
    assert.equal(
        (
            await f.call(
                "PUT",
                `/ingest/uploads/${start.body.uploadId}/0`,
                Buffer.from("x"),
                { raw: true },
            )
        ).status,
        200,
    );
    assert.equal(
        (await f.call("DELETE", `/ingest/uploads/${start.body.uploadId}`))
            .status,
        204,
    );
    assert.notEqual(
        (
            await f.call("PUT", "/tgx/upload/x/0", Buffer.from("x"), {
                raw: true,
            })
        ).status,
        200,
    );
});

test("start validation and proxy error passthrough", async (t) => {
    const f = await fixture(t);
    for (const [change, status, error] of [
        [{ encryptedSize: 18 }, 400, "ingest_bad_size"],
        [
            {
                size: 2097152000,
                encryptedSize: 2097152000 + Math.ceil(2097152000 / 524288) * 16,
            },
            413,
            "file_too_large",
        ],
        [{ keyId: "wrong" }, 409, "ingest_key_mismatch"],
        [
            { sealedKey: Buffer.alloc(383).toString("base64") },
            400,
            "ingest_bad_sealed_key",
        ],
        [{ extra: true }, 400, "ingest_bad_meta"],
    ])
        assert.deepEqual(
            await f.call("POST", "/ingest/uploads", { ...meta, ...change }),
            { status, body: { error } },
        );
    f.tgx.error = new HttpError(429, "busy");
    assert.deepEqual(await f.call("POST", "/ingest/uploads", meta), {
        status: 429,
        body: { error: "busy" },
    });
});

test("encrypted upload limits follow premium status", async (t) => {
    const f = await fixture(t);
    for (const [premium, limit] of [
        [false, 2097152000],
        [true, 4194304000],
    ]) {
        f.tgx.premium = premium;
        assert.equal(
            (await f.call("GET", "/ingest/pubkey")).body.maxEncryptedBytes,
            limit,
        );
        const size = limit - (limit / 524288) * 16;
        assert.deepEqual(
            await f.call("POST", "/ingest/uploads", {
                ...meta,
                size: size + 1,
                encryptedSize: limit + 1,
            }),
            { status: 413, body: { error: "file_too_large" } },
        );
        const accepted = await f.call("POST", "/ingest/uploads", {
            ...meta,
            size,
            encryptedSize: limit,
        });
        assert.equal(accepted.status, 200);
        assert.equal(f.calls.at(-1)[2].parts, limit / 524288);
        await f.call("DELETE", `/ingest/uploads/${accepted.body.uploadId}`);
        f.advance();
    }
});

test("encrypted metadata validation rejects plaintext and malformed fields", async (t) => {
    const f = await fixture(t);
    const bad = [
        { ...meta, name: "secret.txt" },
        { ...meta, mime: "text/plain" },
        {
            ...meta,
            meta: { ...metadata, iv: Buffer.alloc(11).toString("base64") },
        },
        {
            ...meta,
            meta: { ...metadata, ct: Buffer.alloc(16).toString("base64") },
        },
        {
            ...meta,
            meta: { ...metadata, ct: Buffer.alloc(2049).toString("base64") },
        },
        { ...meta, meta: { ...metadata, extra: true } },
        { ...meta, meta: { ...metadata, ct: metadata.ct.slice(0, -2) + "B=" } },
        { ...meta, meta: null },
        { ...meta, meta: [] },
    ];
    for (const body of bad)
        assert.deepEqual(await f.call("POST", "/ingest/uploads", body), {
            status: 400,
            body: { error: "ingest_bad_meta" },
        });
    assert.equal((await f.call("POST", "/ingest/uploads", meta)).status, 200);
    f.advance();
    assert.equal(
        (
            await f.call("POST", "/ingest/uploads", {
                ...meta,
                meta: {
                    ...metadata,
                    ct: Buffer.alloc(2048).toString("base64"),
                },
            })
        ).status,
        200,
    );
});

test("plaintext names do not reach storage or Telegram", async (t) => {
    const f = await fixture(t);
    const sentinel = "plaintext-sensitive-name-742.txt";
    assert.equal(
        (await f.call("POST", "/ingest/uploads", { ...meta, name: sentinel }))
            .status,
        400,
    );
    const id = (await f.call("POST", "/ingest/uploads", meta)).body.uploadId;
    assert.equal(
        (await f.call("POST", `/ingest/uploads/${id}/finish`)).status,
        200,
    );
    const pending = f.db.data.users.alice.ingest.pending[0];
    assert.deepEqual(pending.meta, metadata);
    assert.equal("name" in pending, false);
    assert.equal("mime" in pending, false);
    assert.equal(
        (await readFile(join(f.dir, "db.json"), "utf8")).includes(sentinel),
        false,
    );
    assert.equal(JSON.stringify(f.calls).includes(sentinel), false);
    const finish = f.calls.find((call) => call[0] === "finish")[3];
    assert.match(finish.name, /^cg-[0-9a-f]{16}\.bin$/);
    assert.equal(finish.mime, "application/octet-stream");
    assert.equal(finish.forceDocument, true);
});

test("quota and token start limits", async (t) => {
    const f = await fixture(t),
        pending = f.db.data.users.alice.ingest.pending;
    pending.push({ encryptedSize: 10 * 1024 ** 3 - 16 });
    assert.equal(
        (await f.call("POST", "/ingest/uploads", meta)).body.error,
        "ingest_quota",
    );
    pending.splice(
        0,
        1,
        ...Array.from({ length: 200 }, () => ({ encryptedSize: 1 })),
    );
    assert.equal(
        (await f.call("POST", "/ingest/uploads", meta)).body.error,
        "ingest_quota",
    );
    pending.length = 0;
    assert.equal((await f.call("POST", "/ingest/uploads", meta)).status, 200);
    assert.equal((await f.call("POST", "/ingest/uploads", meta)).status, 429);
    f.advance();
    assert.equal((await f.call("POST", "/ingest/uploads", meta)).status, 200);
    f.advance();
    assert.equal((await f.call("POST", "/ingest/uploads", meta)).status, 429);
    pending.push({ encryptedSize: 10 * 1024 ** 3 - 40 });
    assert.equal(
        (await f.call("POST", "/ingest/uploads", meta)).body.error,
        "ingest_quota",
    );
});

test("parts enforce ownership, index and size", async (t) => {
    const f = await fixture(t);
    const id = (await f.call("POST", "/ingest/uploads", meta)).body.uploadId;
    const path = `/ingest/uploads/${id}/3`;
    assert.equal(
        (await f.call("PUT", path, Buffer.from("abc"), { raw: true })).status,
        200,
    );
    assert.deepEqual(f.calls.at(-1), [
        "part",
        "alice",
        id,
        3,
        Buffer.from("abc"),
    ]);
    const foreign = await f.call("PUT", path, Buffer.from("x"), {
        raw: true,
        bearer: other,
    });
    assert.deepEqual(
        foreign,
        await f.call("PUT", "/ingest/uploads/unknown/3", Buffer.from("x"), {
            raw: true,
        }),
    );
    assert.equal(foreign.status, 404);
    assert.equal(
        (
            await f.call("PUT", `/ingest/uploads/${id}/-1`, Buffer.from("x"), {
                raw: true,
            })
        ).status,
        400,
    );
    assert.equal(
        (
            await f.call("PUT", path, Buffer.alloc(4 * 1024 * 1024 + 1), {
                raw: true,
            })
        ).status,
        413,
    );
});

test("finish is idempotent, pending is private, and ack and delete remove items", async (t) => {
    const f = await fixture(t);
    const id = (await f.call("POST", "/ingest/uploads", meta)).body.uploadId;
    const first = await f.call("POST", `/ingest/uploads/${id}/finish`);
    assert.equal(first.body.messageId, 123);
    assert.deepEqual(
        await f.call("POST", `/ingest/uploads/${id}/finish`),
        first,
    );
    assert.equal(f.calls.filter((c) => c[0] === "finish").length, 1);
    const finish = f.calls.find((c) => c[0] === "finish")[3];
    assert.match(finish.name, /^cg-[0-9a-f]{16}\.bin$/);
    assert.equal(finish.mime, "application/octet-stream");
    assert.equal(finish.forceDocument, true);
    let list = (await f.call("GET", "/ingest/pending", null, { cookie: true }))
        .body;
    assert.equal(list.length, 1);
    assert.equal(list[0].messageId, 123);
    assert.deepEqual(list[0].meta, metadata);
    assert.equal("name" in list[0], false);
    assert.equal("mime" in list[0], false);
    assert.equal("tokenId" in list[0], false);
    assert.equal("uploadId" in list[0], false);
    assert.equal(
        (
            await f.call(
                "POST",
                `/ingest/pending/${first.body.pendingId}/ack`,
                {},
                { cookie: true },
            )
        ).status,
        204,
    );
    assert.equal(
        (
            await f.call(
                "POST",
                `/ingest/pending/${first.body.pendingId}/ack`,
                {},
                { cookie: true },
            )
        ).body.error,
        "ingest_pending_missing",
    );
    f.advance();
    const second = (await f.call("POST", "/ingest/uploads", meta)).body
        .uploadId;
    const pendingId = (await f.call("POST", `/ingest/uploads/${second}/finish`))
        .body.pendingId;
    assert.equal(
        (
            await f.call(
                "DELETE",
                `/ingest/pending/${pendingId}`,
                {},
                { cookie: true },
            )
        ).status,
        204,
    );
    list = (await f.call("GET", "/ingest/pending", null, { cookie: true }))
        .body;
    assert.deepEqual(list, []);
});

test("revocation retains pending items and logs contain no token secrets", async (t) => {
    const f = await fixture(t);
    const id = (await f.call("POST", "/ingest/uploads", meta)).body.uploadId;
    await f.call("POST", `/ingest/uploads/${id}/finish`);
    assert.equal(
        (
            await f.call(
                "DELETE",
                "/ingest/tokens/123456789abc",
                {},
                { cookie: true },
            )
        ).status,
        204,
    );
    assert.equal((await f.call("POST", "/ingest/uploads", meta)).status, 401);
    assert.equal(
        (await f.call("GET", "/ingest/pending", null, { cookie: true })).body
            .length,
        1,
    );
    assert.equal(f.logs.join("\n").includes(token), false);
    assert.equal(f.logs.join("\n").includes(secret), false);
});
