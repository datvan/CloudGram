import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import http from "node:http";
import test from "node:test";

process.env.CLOUDGRAM_HELPER_NO_START = "1";
const { startHelper } = await import("../../public/helper/cloudgram-helper.mjs");

async function setup(t, handler, address = "8.8.8.8", now = Date.now, browserCapture) {
    const calls = [];
    const server = await startHelper({ port: 0, deps: {
        extractors: [],
        now,
        browserCapture,
        fetchLookup: (_host, _options, cb) => cb(null, [{ address, family: 4 }]),
        fetchRequest(url, options, callback) {
            const req = new EventEmitter();
            req.setTimeout = () => {};
            req.destroy = (err) => { if (err) req.emit("error", err); };
            req.end = (body) => {
                const send = () => {
                    calls.push({ url: url.href, options, body });
                    const spec = handler(url, options, body, calls);
                    const response = Readable.from([spec.body || ""]);
                    response.statusCode = spec.status || 200;
                    response.headers = spec.headers || {};
                    callback(response);
                };
                if (url.hostname.startsWith("[")) return send();
                options.lookup(url.hostname, { family: 0 }, (err) => {
                    if (err) req.emit("error", err); else send();
                });
            };
            return req;
        },
    } });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const call = (url, headers = {}, route = "fetch") => new Promise((resolve, reject) => {
        http.get({ host: "127.0.0.1", port: server.address().port,
            path: `/${route}?url=${encodeURIComponent(url)}`,
            headers: { Origin: "http://localhost:5173", "X-CloudGram": "1", ...headers },
        }, (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
        }).on("error", reject);
    });
    return { call, calls, port: server.address().port };
}

const page = "https://filester.me/d/abc";
const json = (value) => ({ body: JSON.stringify(value) });
const resolved = (token = "secret") => json({ success: true, file: "file", token, name: "a b.mp4", expires_in: 1800 });

test("filester resolves, streams and resumes from cached link", async (t) => {
    const { call, calls } = await setup(t, (url, options) => url.hostname === "filester.me" ? resolved() :
        options.headers.Range ? { status: 206, headers: { "content-length": "3", "content-range": "bytes 2-4/5" }, body: "llo" } :
        { headers: { "content-length": "5" }, body: "hello" });
    const first = await call(page);
    assert.equal(first.body, "hello");
    assert.equal(first.headers["x-file-name"], "a%20b.mp4");
    assert.equal(first.headers["x-file-size"], "5");
    assert.match(first.headers["access-control-expose-headers"], /X-File-Name/);
    assert.deepEqual(JSON.parse(calls[0].body), { file_slug: "abc" });
    assert.match(calls[1].url, /^https:\/\/cn1\.filester\.me\/v2\/file\?token=secret/);
    const resumed = await call(page, { Range: "bytes=2-" });
    assert.equal(resumed.status, 206);
    assert.equal(resumed.headers["content-range"], "bytes 2-4/5");
    assert.equal(resumed.headers["x-file-size"], "5");
    assert.equal(resumed.body, "llo");
    assert.equal(calls.length, 3);
});

test("expired upstream link is resolved again", async (t) => {
    let resolves = 0;
    const { call } = await setup(t, (url) => {
        if (url.hostname === "filester.me") return resolved(String(++resolves));
        return url.searchParams.get("token") === "1" ? { status: 403 } : { body: "new" };
    });
    assert.equal((await call(page)).body, "new");
    assert.equal(resolves, 2);
});

test("cached link expires at the resolver deadline", async (t) => {
    let now = Date.now();
    let resolves = 0;
    const { call } = await setup(t, (url) => {
        if (url.hostname === "filester.me") return resolved(String(++resolves));
        return { body: url.searchParams.get("token") };
    }, "8.8.8.8", () => now);
    assert.equal((await call(page)).body, "1");
    now += 1800000;
    assert.equal((await call(page)).body, "2");
    assert.equal(resolves, 2);
});

test("redirect to private literal and private DNS are blocked", async (t) => {
    const first = await setup(t, () => ({ status: 302, headers: { location: "https://127.0.0.1/secret" } }));
    const redirect = await first.call("https://example.com/file");
    assert.equal(redirect.status, 403);
    assert.equal(JSON.parse(redirect.body).error.code, "blocked_address");
    const second = await setup(t, () => { throw new Error("must not connect"); }, "10.0.0.1");
    const dns = await second.call("https://example.com/file");
    assert.equal(dns.status, 403);
    assert.equal(JSON.parse(dns.body).error.code, "blocked_address");
});

test("IPv6 transition addresses are blocked", async (t) => {
    const { call } = await setup(t, () => { throw new Error("must not connect"); });
    for (const address of ["2002:0a00:0001::1", "2001:0:c000:201::1"]) {
        const response = await call(`https://[${address}]/file`);
        assert.equal(response.status, 403);
        assert.equal(JSON.parse(response.body).error.code, "blocked_address");
    }
});

test("HTML, unsupported ranges, invalid URLs and foreign origins are rejected", async (t) => {
    const { call } = await setup(t, (url) => url.pathname === "/html" ?
        { headers: { "content-type": "text/html; charset=utf-8" }, body: "page" } : { body: "file" });
    for (const [url, headers, status, code] of [
        ["https://example.com/html", {}, 415, "not_a_file"],
        ["https://example.com/file", { Range: "bytes=5-" }, 502, "range_unsupported"],
        ["http://example.com/file", {}, 400, "bad_url"],
    ]) {
        const result = await call(url, headers);
        assert.equal(result.status, status);
        assert.equal(JSON.parse(result.body).error.code, code);
    }
    assert.equal((await call("https://example.com/file", { Origin: "https://evil.example" })).status, 403);
});

test("direct filename star is decoded and encoded for the browser", async (t) => {
    const { call } = await setup(t, () => ({ headers: { "content-disposition": "attachment; filename*=UTF-8''hello%20world.txt" }, body: "x" }));
    assert.equal((await call("https://example.com/file")).headers["x-file-name"], "hello%20world.txt");
});

const gofilePage = "https://gofile.io/d/abcd";
const gofileFile = { type: "file", name: "sample.txt", link: "https://store.gofile.io/file" };
const captureResult = (data) => ({ status: 200, body: JSON.stringify({ status: "ok", data }), cookies: [{ name: "accountToken", value: "secret", domain: ".gofile.io" }] });

test("gofile lists and independently fetches folder children with shared captures", async (t) => {
    let now = 100000;
    let captures = 0;
    const folder = {
        type: "folder", name: "folder", childrenCount: 2,
        children: {
            a: { type: "file", name: "first.bin", size: 5, link: "https://store.gofile.io/a" },
            b: { type: "file", name: "second.bin", size: 5, link: "https://store.gofile.io/b" },
        },
    };
    const { call, calls } = await setup(t, (url, options) => {
        if (url.pathname === "/a") return { status: captures > 1 ? 403 : 200, body: "first" };
        if (options.headers.Range) return captures === 1
            ? { status: 403 }
            : { status: 206, headers: { "content-range": "bytes 2-4/5" }, body: "llo" };
        return { body: "hello" };
    }, undefined, () => now, async () => { captures++; return captureResult(folder); });
    const listing = await call(gofilePage, {}, "list");
    assert.deepEqual(JSON.parse(listing.body), { name: "folder", files: [
        { id: "a", name: "first.bin", size: 5 }, { id: "b", name: "second.bin", size: 5 },
    ] });
    assert.equal((await call(gofilePage + "#a")).body, "first");
    assert.equal((await call(gofilePage + "#b")).body, "hello");
    assert.equal(captures, 1);
    assert.equal((await call(gofilePage)).status, 422);
    assert.equal((await call(gofilePage + "#missing")).status, 404);
    assert.equal((await call(gofilePage, { Origin: "https://evil.example" }, "list")).status, 403);
    now += 60000;
    const range = await call(gofilePage + "#b", { Range: "bytes=2-" });
    assert.equal(range.status, 206);
    assert.equal(range.body, "llo");
    assert.equal(calls.at(-1).options.headers.Range, "bytes=2-");
    now += 60000;
    assert.equal((await call(gofilePage + "#a")).status, 502);
    assert.equal((await call(gofilePage + "#b")).body, "hello");
    assert.equal(captures, 3);
});

test("gofile refuses incomplete folders and lists unavailable files", async (t) => {
    const file = { type: "file", name: "item.bin", size: 1, isFrozen: true };
    for (const capture of [
        captureResult({ type: "folder", children: { a: file, b: { type: "folder" } } }),
        { ...captureResult({ type: "folder", children: { a: file } }), body: JSON.stringify({ status: "ok", metadata: { hasNextPage: true }, data: { type: "folder", children: { a: file } } }) },
        captureResult({ type: "folder", childrenCount: 2, children: { a: file } }),
    ]) {
        let now = 100000;
        const { call } = await setup(t, () => ({ body: "unexpected" }), undefined, () => now, async () => capture);
        assert.equal((await call(gofilePage, {}, "list")).status, 422);
        now += 60000;
        assert.equal((await call(gofilePage + "#a")).status, 422);
    }
    const { call } = await setup(t, () => ({ body: "ok" }), undefined, undefined, async () =>
        captureResult({ type: "folder", name: "folder", children: { a: file, b: { ...file, isFrozen: false, link: "https://store.gofile.io/b" } } }));
    assert.equal(JSON.parse((await call(gofilePage, {}, "list")).body).files.length, 2);
    assert.equal((await call(gofilePage + "#a")).status, 409);
    assert.equal((await call(gofilePage + "#b")).body, "ok");
});

test("gofile file and single-file folder stream with cookie", async (t) => {
    for (const data of [gofileFile, { type: "folder", children: { a: gofileFile } }]) {
        const captures = [];
        const { call, calls } = await setup(t, () => ({ body: "hello" }), undefined, undefined, async (options) => {
            captures.push(options);
            return captureResult(data);
        });
        const result = await call(gofilePage + "/?foo=bar");
        assert.equal(result.body, "hello");
        assert.equal(result.headers["x-file-name"], "sample.txt");
        assert.equal(calls[0].options.headers.Cookie, "accountToken=secret");
        assert.equal(captures[0].pageUrl, gofilePage);
        assert.equal(captures[0].responsePrefix, "https://api.gofile.io/contents/abcd");
        assert.ok(!JSON.stringify(result).includes("secret"));
    }
});

test("gofile errors are mapped", async (t) => {
    const cases = [
        [{ error: "browser_missing" }, 424, "browser_missing"],
        [{ error: "browser_timeout" }, 502, "upstream"],
        [{ error: "browser_failed" }, 502, "upstream"],
        [captureResult({ type: "folder", children: {} }), 422, "folder_unsupported"],
        [captureResult({ type: "folder", children: { a: gofileFile, b: gofileFile } }), 422, "folder_unsupported"],
        [captureResult({ type: "folder", children: { a: { type: "folder" } } }), 422, "folder_unsupported"],
        [captureResult({ canAccess: false, password: true }), 403, "password_protected"],
        [captureResult({ canAccess: false }), 404, "not_found"],
        [{ status: 200, body: JSON.stringify({ status: "error-notFound" }) }, 404, "not_found"],
        [{ status: 429, body: "" }, 429, "rate_limited"],
        [{ status: 200, body: JSON.stringify({ status: "error-rateLimit" }) }, 429, "rate_limited"],
        [{ status: 200, body: JSON.stringify({ status: "error-notPremium" }) }, 402, "premium_required"],
        ...[{ isFrozen: true }, { overloaded: true }, { link: "" }].map((extra) => [captureResult({ ...gofileFile, ...extra }), 409, "file_unavailable"]),
        [captureResult({ ...gofileFile, link: "https://evil.example/file" }), 502, "upstream"],
        [{ ...captureResult(gofileFile), cookies: [] }, 502, "upstream"],
        [{ status: 200, body: "bad" }, 502, "upstream"],
    ];
    for (const [capture, status, code] of cases) {
        const { call } = await setup(t, () => { throw new Error("unexpected request"); }, undefined, undefined, async () => {
            if (capture.error) throw Object.assign(new Error(capture.error), { fetchCode: capture.error });
            return capture;
        });
        const result = await call(gofilePage);
        assert.equal(result.status, status, code);
        assert.equal(JSON.parse(result.body).error.code, code);
    }
});

test("gofile expired redirect retries a resumed range after cooldown", async (t) => {
    let now = 100000;
    let captures = 0;
    const { call, calls } = await setup(t, (_url, options) => {
        if (!options.headers.Range) return { body: "hello" };
        if (captures === 1) return { status: 302, headers: { location: gofilePage } };
        return { status: 206, headers: { "content-range": "bytes 2-4/5" }, body: "llo" };
    }, undefined, () => now, async () => { captures++; return captureResult(gofileFile); });
    assert.equal((await call(gofilePage)).body, "hello");
    now += 60000;
    const result = await call(gofilePage, { Range: "bytes=2-" });
    assert.equal(result.body, "llo");
    assert.equal(result.status, 206);
    assert.equal(captures, 2);
    assert.equal(calls.at(-1).options.headers.Range, "bytes=2-");
});

test("gofile 403 mid-resume recaptures and continues", async (t) => {
    let now = 100000;
    let captures = 0;
    const { call, calls } = await setup(t, (_url, options) => {
        if (!options.headers.Range) return { body: "hello" };
        if (captures === 1) return { status: 403 };
        return { status: 206, headers: { "content-range": "bytes 2-4/5" }, body: "llo" };
    }, undefined, () => now, async () => { captures++; return captureResult(gofileFile); });
    assert.equal((await call(gofilePage)).body, "hello");
    now += 60000;
    const result = await call(gofilePage, { Range: "bytes=2-" });
    assert.equal(result.status, 206);
    assert.equal(result.body, "llo");
    assert.equal(captures, 2);
    assert.equal(calls.at(-1).options.headers.Range, "bytes=2-");
});
test("gofile does not recapture within 60 seconds", async (t) => {
    let captures = 0;
    const { call } = await setup(t, () => ({ status: 302, headers: { location: gofilePage } }), undefined, () => 100000, async () => {
        captures++; return captureResult(gofileFile);
    });
    const result = await call(gofilePage);
    assert.equal(result.status, 502);
    assert.equal(JSON.parse(result.body).error.code, "upstream");
    assert.equal(captures, 1);
});

test("GET redirects retain range and only retain cookies on gofile hosts", async (t) => {
    for (const status of [301, 302, 303]) {
        for (const host of ["cdn.gofile.io", "example.com"]) {
            const { call, calls } = await setup(t, (url) => url.hostname === "store.gofile.io"
                ? { status, headers: { location: `https://${host}/file` } }
                : { status: 206, headers: { "content-range": "bytes 2-4/5" }, body: "llo" },
            undefined, undefined, async () => captureResult(gofileFile));
            const result = await call(gofilePage, { Range: "bytes=2-" });
            assert.equal(result.status, 206);
            assert.equal(result.body, "llo");
            assert.equal(calls[1].options.headers.Range, "bytes=2-");
            assert.equal(calls[1].options.headers.Cookie, host === "cdn.gofile.io" ? "accountToken=secret" : undefined);
        }
    }
    for (const status of [301, 302, 303]) {
        const { call, calls } = await setup(t, (url) => {
            if (url.hostname === "filester.me") return { status, headers: { location: "https://api.example.com/resolve" } };
            if (url.hostname === "api.example.com") return resolved();
            return { body: "ok" };
        });
        assert.equal((await call(page)).body, "ok");
        assert.equal(calls[1].options.method, "GET");
        assert.equal(calls[1].body, undefined);
        assert.deepEqual(calls[1].options.headers, { "User-Agent": "Mozilla/5.0 (compatible; CloudGram Helper)" });
    }
});

test("failed gofile captures are throttled except missing browser and client abort", async (t) => {
    for (const failure of ["browser_timeout", "browser_failed", "response", "browser_missing"]) {
        let now = 100000;
        let captures = 0;
        const { call } = await setup(t, () => ({ body: "ok" }), undefined, () => now, async () => {
            captures++;
            if (failure === "response") return { status: 500, body: "{}" };
            throw Object.assign(new Error(failure), { fetchCode: failure });
        });
        await call(gofilePage);
        await call(gofilePage);
        assert.equal(captures, failure === "browser_missing" ? 2 : 1, failure);
        now += 60000;
        await call(gofilePage);
        assert.equal(captures, failure === "browser_missing" ? 3 : 2, failure);
    }

    let captures = 0;
    let started;
    const ready = new Promise((resolve) => { started = resolve; });
    let aborted;
    const stopped = new Promise((resolve) => { aborted = resolve; });
    const { call, port } = await setup(t, () => ({ body: "ok" }), undefined, () => 100000, async ({ signal }) => {
        captures++;
        if (captures > 1) return captureResult(gofileFile);
        started();
        await new Promise((resolve, reject) => signal.addEventListener("abort", () => {
            aborted();
            reject(signal.reason);
        }, { once: true }));
    });
    const req = http.get({ host: "127.0.0.1", port,
        path: `/fetch?url=${encodeURIComponent(gofilePage)}`,
        headers: { Origin: "http://localhost:5173", "X-CloudGram": "1" },
    });
    req.on("error", () => {});
    await ready;
    req.destroy();
    await stopped;
    assert.equal((await call(gofilePage)).body, "ok");
    assert.equal(captures, 2);
});

test("gofile cookie is stripped on off-site redirects", async (t) => {
    const { call, calls } = await setup(t, (url) => url.hostname === "store.gofile.io"
        ? { status: 302, headers: { location: "https://example.com/file" } } : { body: "ok" },
    undefined, undefined, async () => captureResult(gofileFile));
    assert.equal((await call(gofilePage)).body, "ok");
    assert.equal(calls[0].options.headers.Cookie, "accountToken=secret");
    assert.equal(calls[1].options.headers.Cookie, undefined);
});
