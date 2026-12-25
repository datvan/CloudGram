/**
 * Resolving Dropbox shared links: only Dropbox links go out, and only a
 * redirect onto Dropbox's download host comes back.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { Dropbox, normalizeLink } from "../dropbox.js";
import { CloudGramApi } from "../app.js";
import { createApiServer } from "../http.js";

const LINK = "https://www.dropbox.com/scl/fo/abc123/HASH?rlkey=key&dl=0";

function make(replies) {
    const calls = [];
    const dropbox = new Dropbox({
        now: () => 0,
        authenticate: async () => ({ user: { username: "u" } }),
        fetch: async (url, options) => {
            calls.push({ url: String(url), options });
            const next = replies.shift();
            if (next instanceof Error) throw next;
            return {
                status: next.status,
                headers: new Headers(
                    next.location ? { location: next.location } : {},
                ),
                body: null,
            };
        },
    });
    const resolve = (url) => dropbox.resolve({ body: { url } }, {});
    return { resolve, calls };
}

test("list route requires a session", async () => {
    const db = { data: { users: {}, sessions: {}, shares: {} } };
    const api = new CloudGramApi({ db, pepper: "x".repeat(40) });
    const server = createApiServer(api, {
        origin: "https://cg.test",
        diagLog: false,
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
        const response = await fetch(
            `http://127.0.0.1:${server.address().port}/api/dropbox/list`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Origin: "https://cg.test",
                },
                body: JSON.stringify({ url: LINK }),
            },
        );
        assert.equal(response.status, 401);
    } finally {
        await new Promise((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
        );
    }
});

test("normalizeLink takes Dropbox shared links only", () => {
    assert.equal(
        normalizeLink(LINK).href,
        "https://www.dropbox.com/scl/fo/abc123/HASH?rlkey=key&dl=1",
    );
    assert.equal(
        normalizeLink("https://dropbox.com/s/xyz/a.jpg").href,
        "https://www.dropbox.com/s/xyz/a.jpg?dl=1",
    );
    for (const bad of [
        "http://www.dropbox.com/scl/fo/a/b",
        "https://www.dropbox.com.evil.test/scl/fo/a/b",
        "https://evil.test/scl/fo/a/b",
        "https://www.dropbox.com/home",
        "https://www.dropbox.com/scl/fx/a",
        "not a url",
        "",
    ]) {
        assert.equal(normalizeLink(bad), null, bad);
    }
});

test("returns the download URL Dropbox redirects to", async () => {
    const target = "https://uc1.dl.dropboxusercontent.com/zip_download_get/T";
    const { resolve, calls } = make([{ status: 302, location: target }]);
    assert.deepEqual(await resolve(LINK), { url: target });
    assert.equal(calls[0].options.redirect, "manual");
    assert.match(calls[0].url, /dl=1/);
});

test("follows Dropbox's own rewrites, nothing else", async () => {
    const target = "https://uc2.dl.dropboxusercontent.com/cd/0/get/X";
    const ok = make([
        { status: 301, location: "/scl/fi/new/a.jpg?rlkey=k&dl=1" },
        { status: 302, location: target },
    ]);
    assert.deepEqual(await ok.resolve(LINK), { url: target });

    const away = make([{ status: 302, location: "https://evil.test/x" }]);
    await assert.rejects(away.resolve(LINK), { code: "dropbox_unavailable" });
    const http = make([
        { status: 302, location: "http://uc.dl.dropboxusercontent.com/x" },
    ]);
    await assert.rejects(http.resolve(LINK), { code: "dropbox_unavailable" });
});

function apiDropbox(fetch, options = {}) {
    return new Dropbox({
        authenticate: async () => ({ user: { username: "u" } }),
        now: () => 0,
        key: "key",
        secret: "secret-value",
        fetch,
        ...options,
    });
}

const json = (data, status = 200) => ({
    status,
    json: async () => data,
});
const list = (dropbox, url = LINK) => dropbox.list({ body: { url } }, {});
const pathResolve = (dropbox, path = "sub/a.jpg") =>
    dropbox.resolve({ body: { url: LINK, path } }, {});

test("lists nested folders and paginated files sequentially", async () => {
    const bodies = [];
    const pages = [
        {
            entries: [
                { ".tag": "folder", name: "Sub" },
                { ".tag": "file", name: "a", size: 1 },
            ],
            has_more: true,
            cursor: "c",
        },
        {
            entries: [{ ".tag": "file", name: "skip", is_downloadable: false }],
            has_more: false,
        },
        {
            entries: [{ ".tag": "file", name: "B.jpg", size: 2 }],
            has_more: false,
        },
    ];
    const db = apiDropbox(async (url, options) => {
        bodies.push([url, JSON.parse(options.body)]);
        return json(pages.shift());
    });
    assert.deepEqual(await list(db), {
        files: [
            { path: "a", size: 1 },
            { path: "Sub/B.jpg", size: 2 },
        ],
    });
    assert.deepEqual(bodies[1][1], { cursor: "c" });
    assert.equal(bodies[2][1].path, "/Sub");
});

test("listing caps files, depth, calls and elapsed time", async () => {
    const many = apiDropbox(async () =>
        json({
            entries: Array.from({ length: 10001 }, (_, i) => ({
                ".tag": "file",
                name: String(i),
                size: 1,
            })),
            has_more: false,
        }),
    );
    await assert.rejects(list(many), { code: "dropbox_too_big" });
    const atLimit = apiDropbox(async () =>
        json({
            entries: Array.from({ length: 10000 }, (_, i) => ({
                ".tag": "file",
                name: String(i),
                size: 1,
            })),
            has_more: false,
        }),
    );
    assert.equal((await list(atLimit)).files.length, 10000);
    const deep = apiDropbox(async () =>
        json({ entries: [{ ".tag": "folder", name: "x" }], has_more: false }),
    );
    await assert.rejects(list(deep), { code: "dropbox_too_big" });
    let calls = 0;
    const paginated = apiDropbox(async () => {
        calls++;
        return json({ entries: [], has_more: true, cursor: "c" });
    });
    await assert.rejects(list(paginated), { code: "dropbox_too_big" });
    assert.equal(calls, 300);
    let now = 0;
    const slow = apiDropbox(
        async () => {
            now = 60_000;
            return json({ entries: [], has_more: false });
        },
        { now: () => now },
    );
    await assert.rejects(list(slow), { code: "dropbox_too_big" });
});

test("validates folder links, paths and credentials", async () => {
    const db = apiDropbox(async () => {
        throw Error("unexpected");
    });
    await assert.rejects(list(db, "https://www.dropbox.com/s/a/file"), {
        code: "dropbox_bad_link",
    });
    for (const path of [
        "",
        "/a",
        "a/",
        "a//b",
        ".",
        "a/../b",
        "a\\b",
        "a\nb",
        "a".repeat(4097),
        null,
        1,
    ]) {
        await assert.rejects(pathResolve(db, path), {
            code: "dropbox_bad_path",
        });
    }
    for (const options of [{ key: "" }, { secret: "" }]) {
        const off = apiDropbox(async () => {
            throw Error("unexpected");
        }, options);
        await assert.rejects(list(off), { code: "dropbox_off" });
        await assert.rejects(pathResolve(off), { code: "dropbox_off" });
    }
});

test("maps API errors without exposing secrets or response bodies", async () => {
    for (const [status, data, code] of [
        [429, {}, "dropbox_busy"],
        [
            409,
            { error_summary: "path/not_found/secret-value" },
            "dropbox_not_found",
        ],
        [409, { error_summary: "secret-value" }, "dropbox_unavailable"],
        [400, {}, "dropbox_misconfigured"],
        [401, {}, "dropbox_misconfigured"],
        [403, {}, "dropbox_misconfigured"],
        [500, {}, "dropbox_unreachable"],
    ]) {
        const db = apiDropbox(async () => json(data, status));
        await assert.rejects(list(db), (error) => {
            assert.equal(error.code, code);
            assert.ok(!JSON.stringify(error).includes("secret-value"));
            return true;
        });
    }
    for (const fetch of [
        async () => {
            throw Error("secret-value");
        },
        async () => ({
            status: 200,
            json: async () => {
                throw Error("secret-value");
            },
        }),
    ]) {
        await assert.rejects(list(apiDropbox(fetch)), {
            code: "dropbox_unreachable",
        });
    }
});

test("resolves a file, refuses the folder ZIP, and separates windows", async () => {
    const target = "https://uc.dl.dropboxusercontent.com/file";
    let apiCalls = 0;
    const db = apiDropbox(async (url, options) => {
        if (options.method === "POST") {
            apiCalls++;
            assert.equal(JSON.parse(options.body).path, "/sub/a.jpg");
            return json({
                url: "https://www.dropbox.com/scl/fo/file/new?rlkey=x",
            });
        }
        return {
            status: 302,
            headers: new Headers({ location: target }),
            body: null,
        };
    });
    for (let i = 0; i < 120; i++) await db.resolve({ body: { url: LINK } }, {});
    await assert.rejects(db.resolve({ body: { url: LINK } }, {}), {
        code: "rate_limited",
    });
    assert.deepEqual(await pathResolve(db), { url: target });
    assert.equal(apiCalls, 1);
    const zip = apiDropbox(async () => json({ url: LINK }));
    await assert.rejects(pathResolve(zip), { code: "dropbox_unavailable" });
    for (let i = 0; i < 999; i++) await pathResolve(db);
    await assert.rejects(pathResolve(db), { code: "rate_limited" });
});

test("maps Dropbox failures to readable errors", async () => {
    await assert.rejects(make([]).resolve("https://evil.test/scl/fo/a/b"), {
        code: "dropbox_bad_link",
    });
    await assert.rejects(make([{ status: 404 }]).resolve(LINK), {
        code: "dropbox_not_found",
    });
    // a password page or a folder too big to zip comes back as HTML
    await assert.rejects(make([{ status: 200 }]).resolve(LINK), {
        code: "dropbox_unavailable",
    });
    await assert.rejects(make([{ status: 429 }]).resolve(LINK), {
        code: "dropbox_busy",
    });
    await assert.rejects(make([new Error("ECONNRESET")]).resolve(LINK), {
        code: "dropbox_unreachable",
    });
});
