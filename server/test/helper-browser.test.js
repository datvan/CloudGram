import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";

process.env.CLOUDGRAM_HELPER_NO_START = "1";
const { browserCapture } = await import("../../public/helper/cloudgram-helper.mjs");
const options = { pageUrl: "https://gofile.io/d/abcd", responsePrefix: "https://api.gofile.io/contents/" };

function fakeBrowser({ respond = true, close = true } = {}) {
    const child = new EventEmitter();
    const output = new PassThrough();
    const commands = [];
    let killed = false;
    const emit = (message) => {
        const bytes = Buffer.from(JSON.stringify(message) + "\0");
        output.write(bytes.subarray(0, 7));
        output.write(bytes.subarray(7));
    };
    const input = new Writable({ write(chunk, encoding, done) {
        const msg = JSON.parse(chunk.toString().slice(0, -1));
        commands.push(msg);
        if (msg.method === "Browser.close") {
            if (close) queueMicrotask(() => child.emit("exit", 0));
        } else if (respond) {
            const results = { "Target.createTarget": { targetId: "target" }, "Target.attachToTarget": { sessionId: "session" }, "Network.getResponseBody": { body: "héllo" }, "Network.getCookies": { cookies: [{ name: "a", value: "b", domain: ".gofile.io", path: "/" }] } };
            queueMicrotask(() => {
                emit({ id: msg.id, result: results[msg.method] || {} });
                if (msg.method === "Page.navigate") {
                    const event = (method, params) => emit({ sessionId: "session", method, params });
                    for (const [id, method] of [["preflight", "OPTIONS"], ["get", "GET"]]) {
                        event("Network.requestWillBeSent", { requestId: id, request: { method } });
                        event("Network.responseReceived", { requestId: id, response: { url: options.responsePrefix + "abc", status: id === "get" ? 201 : 204 } });
                        event("Network.loadingFinished", { requestId: id });
                    }
                }
            });
        }
        done();
    } });
    child.stdio = [null, null, null, input, output];
    child.kill = () => { killed = true; child.emit("exit", 0); };
    return { child, commands, get killed() { return killed; } };
}

function deps(fake) {
    return { findBrowser: () => "browser", profileDir: "profile", spawn: (bin, args, opts) => {
        assert.equal(bin, "browser");
        assert.deepEqual(args, ["--headless=new", "--remote-debugging-pipe", "--user-data-dir=profile", "--no-first-run", "--no-default-browser-check", "about:blank"]);
        assert.deepEqual(opts.stdio, ["ignore", "ignore", "ignore", "pipe", "pipe"]);
        assert.equal(opts.shell, false);
        return fake.child;
    } };
}

test("captures first GET, ignoring preflight and handling split frames", async () => {
    const fake = fakeBrowser();
    assert.deepEqual(await browserCapture(options, deps(fake)), { status: 201, body: "héllo", cookies: [{ name: "a", value: "b", domain: ".gofile.io" }] });
    assert.equal(fake.commands.find((c) => c.method === "Network.getResponseBody").params.requestId, "get");
    assert.deepEqual(fake.commands.find((c) => c.method === "Network.getCookies").params.urls, ["https://gofile.io/", "https://api.gofile.io/"]);
    assert.equal(fake.commands.at(-1).method, "Browser.close");
});

test("timeout closes and kills an unresponsive browser", async () => {
    const fake = fakeBrowser({ respond: false, close: false });
    await assert.rejects(browserCapture({ ...options, timeoutMs: 10 }, deps(fake)), { fetchCode: "browser_timeout" });
    assert.equal(fake.killed, true);
});

test("abort closes and kills an unresponsive browser", async () => {
    const fake = fakeBrowser({ respond: false, close: false });
    const controller = new AbortController();
    const capture = browserCapture({ ...options, signal: controller.signal }, deps(fake));
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(capture, { name: "AbortError" });
    assert.equal(fake.killed, true);
});

test("rejects invalid URLs and missing browsers", async () => {
    await assert.rejects(browserCapture({ ...options, pageUrl: "https://gofile.io/d/abc?x=1" }), { fetchCode: "bad_url" });
    await assert.rejects(browserCapture(options, { findBrowser: () => null }), { fetchCode: "browser_missing" });
});
