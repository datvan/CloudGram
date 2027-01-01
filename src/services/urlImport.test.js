import test from "node:test";
import assert from "node:assert/strict";
import { File } from "node:buffer";
import { downloadViaHelper, listViaHelper, probeUrlHelper } from "./urlImport.js";

globalThis.File ??= File;
const bytes = (s) => new TextEncoder().encode(s);
function response(text, { total = 6, status = 200, range, broken = false } = {}) {
    return new Response(new ReadableStream({
        start(controller) {
            if (text) controller.enqueue(bytes(text));
            if (broken) controller.error(new Error("dropped"));
            else controller.close();
        },
    }), { status, headers: { "X-File-Name": "hello.txt", "X-File-Size": String(total), ...(range ? { "Content-Range": range } : {}) } });
}
function fixture(fetch) {
    const state = { chunks: [], discarded: false, cleaned: false, requests: [] };
    const sink = {
        async cleanupStale() { state.cleaned = true; },
        async open(name) {
            state.openName = name;
            return {
                async append(chunk) { state.chunks.push(chunk.slice()); },
                async finalize() { return { file: new File(state.chunks, "temp") }; },
                async discard() { state.discarded = true; },
            };
        },
    };
    const deps = {
        sink, sleep: async () => {},
        fetch: async (...args) => { state.requests.push(args); return fetch(...args); },
    };
    return { state, deps };
}

test("downloads, reports metadata and progress, and disposes", async () => {
    const { state, deps } = fixture(async () => response("abcdef"));
    const info = [], progress = [];
    const result = await downloadViaHelper({ url: "https://example.com/a", onInfo: (x) => info.push(x), onProgress: (...x) => progress.push(x) }, deps);
    assert.deepEqual(info, [{ name: "hello.txt", size: 6 }]);
    assert.deepEqual(progress, [[6, 6]]);
    assert.equal(result.file.name, "hello.txt");
    assert.equal(result.file.type, "text/plain");
    assert.equal(await result.file.text(), "abcdef");
    assert.equal(state.cleaned, true);
    await result.dispose();
    assert.equal(state.discarded, true);
});

test("buffers small chunks and flushes a dropped stream before resuming", async () => {
    const chunkSize = 32 * 1024;
    const firstChunks = 130;
    const remainingChunks = 4;
    const offset = firstChunks * chunkSize;
    const total = (firstChunks + remainingChunks) * chunkSize;
    const remoteName = `${"文".repeat(200)}.txt`;
    let requests = 0;
    const { state, deps } = fixture(async () => {
        const first = requests++ === 0;
        let sent = 0;
        const limit = first ? firstChunks : remainingChunks;
        return new Response(new ReadableStream({
            pull(controller) {
                if (sent < limit) {
                    controller.enqueue(new Uint8Array(chunkSize).fill(first ? 65 : 66));
                    sent++;
                } else if (first) controller.error(new Error("dropped"));
                else controller.close();
            },
        }), {
            status: first ? 200 : 206,
            headers: {
                "X-File-Name": encodeURIComponent(remoteName),
                "X-File-Size": String(total),
                ...(!first && { "Content-Range": `bytes ${offset}-${total - 1}/${total}` }),
            },
        });
    });
    const result = await downloadViaHelper({ url: "https://example.com" }, deps);
    assert.equal(state.openName, "download");
    assert.equal(result.file.name, remoteName);
    assert.equal(state.requests[1][1].headers.Range, `bytes=${offset}-`);
    assert.deepEqual(state.chunks.map((chunk) => chunk.length), [4 * 1024 * 1024, 2 * chunkSize, 4 * chunkSize]);
    const data = new Uint8Array(await result.file.arrayBuffer());
    assert.ok(data.subarray(0, offset).every((value) => value === 65));
    assert.ok(data.subarray(offset).every((value) => value === 66));
    await result.dispose();
});

test("rejects an initial partial response without retrying", async () => {
    const { state, deps } = fixture(async () => response("abc", { status: 206, range: "bytes 0-2/6" }));
    await assert.rejects(downloadViaHelper({ url: "x" }, deps), { code: "upstream" });
    assert.equal(state.requests.length, 1);
    assert.equal(state.requests[0][1].headers.Range, undefined);
    assert.equal(state.openName, undefined);
});

test("passes Gofile errors through without retrying", async () => {
    for (const code of ["browser_missing", "folder_unsupported", "password_protected", "rate_limited", "premium_required", "file_unavailable"]) {
        const { state, deps } = fixture(async () => Response.json({ error: { code } }, { status: 400 }));
        await assert.rejects(downloadViaHelper({ url: "https://gofile.io/d/id" }, deps), { code });
        assert.equal(state.requests.length, 1);
    }
});

test("lists through the helper and reports helper failures", async () => {
    const url = "https://gofile.io/d/example";
    const signal = new AbortController().signal;
    const expected = { name: "group", files: [{ id: "x", name: "alpha", size: 3 }] };
    const result = await listViaHelper({ url, signal }, { fetch: async (request, options) => {
        assert.equal(new URL(request).searchParams.get("url"), url);
        assert.equal(options.headers["X-CloudGram"], "1");
        assert.equal(options.signal, signal);
        return Response.json(expected);
    } });
    assert.deepEqual(result, expected);
    await assert.rejects(listViaHelper({ url }, { fetch: async () => Response.json({ error: { code: "rate_limited" } }, { status: 429 }) }), { code: "rate_limited" });
    await assert.rejects(listViaHelper({ url }, { fetch: async () => Response.json({}, { status: 500 }) }), { code: "upstream" });
    await assert.rejects(listViaHelper({ url }, { fetch: async () => { throw new TypeError("offline"); } }), { code: "helper_missing" });
});

test("requires Gofile support only for Gofile links", async () => {
    const probe = (status, url) => probeUrlHelper({ fetch: async () => Response.json(status) }, url);
    assert.equal(await probe({ fetch: true }, "https://gofile.io/d/id"), "outdated");
    assert.equal(await probe({ fetch: true, sites: ["filester"] }, "https://gofile.io/d/id"), "outdated");
    assert.equal(await probe({ fetch: true, sites: ["filester", "gofile"] }, "https://GOFILE.io/d/id"), "outdated");
    assert.equal(await probe({ fetch: true, folders: true, sites: ["filester", "gofile"] }, "https://GOFILE.io/d/id"), "ready");
    assert.equal(await probe({ fetch: true }, "https://filester.example/file"), "ready");
    assert.equal(await probe({ fetch: true }, "not a url"), "ready");
});

test("preserves the helper's initial not_a_file error", async () => {
    const { state, deps } = fixture(async () => Response.json({ error: { code: "not_a_file" } }, { status: 415 }));
    await assert.rejects(downloadViaHelper({ url: "x" }, deps), { code: "not_a_file" });
    assert.equal(state.requests.length, 1);
    assert.equal(state.openName, undefined);
});

test("resumes a short stream with the written offset", async () => {
    let count = 0;
    const { state, deps } = fixture(async () => ++count === 1 ? response("abc") : response("def", { status: 206, range: "bytes 3-5/6" }));
    const result = await downloadViaHelper({ url: "https://example.com" }, deps);
    assert.equal(state.requests[1][1].headers.Range, "bytes=3-");
    assert.equal(await result.file.text(), "abcdef");
    await result.dispose();
});

test("five failures before any bytes discard the file", async () => {
    let count = 0;
    const { state, deps } = fixture(async () => ++count === 1 ? response("", { broken: true }) : response("", { status: 206, range: "bytes 0-5/6", broken: true }));
    const delays = []; deps.sleep = async (ms) => { delays.push(ms); };
    await assert.rejects(downloadViaHelper({ url: "https://example.com" }, deps), { code: "upstream" });
    assert.equal(state.requests.length, 5);
    assert.deepEqual(delays, [1000, 2000, 4000, 8000]);
    assert.equal(state.discarded, true);
});

test("resumes after a long helper outage", async () => {
    let count = 0, time = 0;
    const { state, deps } = fixture(async () => {
        count++;
        if (count === 1) return response("abc");
        if (count <= 9) throw new TypeError("offline");
        return response("def", { status: 206, range: "bytes 3-5/6" });
    });
    const delays = []; deps.now = () => time; deps.sleep = async (ms) => { delays.push(ms); time += ms; };
    const result = await downloadViaHelper({ url: "x" }, deps);
    assert.equal(await result.file.text(), "abcdef");
    assert.ok(time > 15000);
    assert.ok(delays.every((ms) => ms <= 30000));
    assert.equal(state.requests.at(-1)[1].headers.Range, "bytes=3-");
    await result.dispose();
});

test("discards after 30 minutes without new bytes", async () => {
    let count = 0, time = 0;
    const { state, deps } = fixture(async () => ++count === 1 ? response("abc") : Promise.reject(new TypeError("offline")));
    deps.now = () => time; deps.sleep = async (ms) => { time += ms; };
    await assert.rejects(downloadViaHelper({ url: "x" }, deps), { code: "upstream" });
    assert.equal(time, 30 * 60 * 1000);
    assert.equal(state.discarded, true);
});

test("rejects changed total on resume", async () => {
    let count = 0;
    const { state, deps } = fixture(async () => ++count === 1 ? response("abc") : response("def", { total: 7, status: 206, range: "bytes 3-6/7" }));
    await assert.rejects(downloadViaHelper({ url: "https://example.com" }, deps), { code: "size_changed" });
    assert.equal(state.discarded, true);
});

test("discards and does not retry when a write runs out of space", async () => {
    const { state, deps } = fixture(async () => response("abcdef"));
    const open = deps.sink.open;
    deps.sink.open = async (...args) => {
        const entry = await open(...args);
        entry.append = async () => { throw Object.assign(new Error("NO_SPACE"), { code: "NO_SPACE" }); };
        return entry;
    };
    await assert.rejects(downloadViaHelper({ url: "https://example.com" }, deps), { code: "NO_SPACE" });
    assert.equal(state.discarded, true);
    assert.equal(state.requests.length, 1);
});

test("onInfo exception stops before writing", async () => {
    const { state, deps } = fixture(async () => response("abcdef"));
    const error = new Error("duplicate");
    await assert.rejects(downloadViaHelper({ url: "https://example.com", onInfo() { throw error; } }, deps), (e) => e === error);
    assert.equal(state.chunks.length, 0);
});

test("abort mid-stream discards file", async () => {
    const controller = new AbortController();
    const { state, deps } = fixture(async () => response("abcdef"));
    await assert.rejects(downloadViaHelper({ url: "https://example.com", signal: controller.signal, onProgress() { controller.abort(); } }, deps), { name: "AbortError" });
    assert.equal(state.discarded, true);
});

test("probe ready, outdated and offline", async () => {
    assert.equal(await probeUrlHelper({ fetch: async () => Response.json({ fetch: true }) }), "ready");
    assert.equal(await probeUrlHelper({ fetch: async () => Response.json({}) }), "outdated");
    assert.equal(await probeUrlHelper({ fetch: async () => { throw new Error("offline"); } }), "offline");
});

test("missing size and excess bytes fail", async () => {
    const missing = fixture(async () => new Response("x"));
    await assert.rejects(downloadViaHelper({ url: "x" }, missing.deps), { code: "unknown_size" });
    const extra = fixture(async () => response("abcdefg"));
    await assert.rejects(downloadViaHelper({ url: "x" }, extra.deps), { code: "size_changed" });
    assert.equal(extra.state.discarded, true);
});
