import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("../../public/helper/cloudgram-helper.mjs", import.meta.url));
const origin = "http://localhost:5173";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Other helper test modules set this while importing; do not pass their
// import-only setting to the separately spawned helper-player process.
before(() => { delete process.env.CLOUDGRAM_HELPER_NO_START; });

async function start(t, idle = "1500") {
    const listener = net.createServer();
    await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const port = listener.address().port;
    await new Promise((resolve) => listener.close(resolve));
    const child = spawn(process.execPath, [helper], {
        env: { ...process.env, CLOUDGRAM_HELPER_NO_START: "0", CLOUDGRAM_HELPER_PORT: String(port), CLOUDGRAM_HELPER_IDLE_MS: idle },
        stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (data) => { output += data; });
    const exited = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    await Promise.race([
        new Promise((resolve) => child.stdout.once("data", resolve)),
        exited.then(() => { throw new Error("helper exited before startup"); }),
    ]);
    return { child, port, exited, output: () => output };
}

function request(port, path, method = "GET", body) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path, method, headers: { Origin: origin, "X-CloudGram": "1", Connection: "close" } }, (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
        });
        req.on("error", reject);
        req.end(body);
    });
}

async function expectExit(helper) {
    const result = await Promise.race([helper.exited, delay(5000).then(() => { throw new Error("helper did not exit"); })]);
    assert.deepEqual(result, { code: 0, signal: null });
    assert.match(helper.output(), /CloudGram helper: idle for .* min, exiting\./);
}

test("idle helper exits cleanly", async (t) => {
    const h = await start(t);
    await expectExit(h);
});

test("repeated status and capabilities probes do not extend idle time", async (t) => {
    const h = await start(t);
    const started = Date.now();
    let probes = 0;
    while (Date.now() - started < 2200) {
        try {
            const status = await request(h.port, "/status");
            assert.equal(JSON.parse(status.body).version, 2);
            assert.equal(JSON.parse(status.body).build, crypto.createHash("sha256").update(fs.readFileSync(helper)).digest("hex"));
            probes++;
            assert.equal((await request(h.port, "/extract/capabilities")).status, 200);
            await delay(100);
        } catch (error) {
            if (error.code !== "ECONNREFUSED" && error.code !== "ECONNRESET") throw error;
            break;
        }
    }
    assert.ok(probes >= 2);
    assert.ok(Date.now() - started < 2200, "probes extended idle time");
    await expectExit(h);
});

test("non-probe request resets the idle clock", async (t) => {
    const h = await start(t);
    await delay(900);
    assert.equal((await request(h.port, "/not-a-probe")).status, 404);
    await delay(800);
    assert.equal(h.child.exitCode, null);
    await expectExit(h);
});

test("unfinished response keeps the helper alive and restarts idle time", async (t) => {
    const h = await start(t);
    const req = http.request({ host: "127.0.0.1", port: h.port, path: "/play", method: "POST", headers: { Origin: origin, "X-CloudGram": "1", "Content-Length": "2", Connection: "close" } });
    const response = new Promise((resolve, reject) => {
        req.on("response", (res) => { res.resume(); res.on("end", resolve); });
        req.on("error", reject);
    });
    req.write("{");
    await delay(1900);
    assert.equal(h.child.exitCode, null);
    req.end("}");
    await response;
    await delay(800);
    assert.equal(h.child.exitCode, null);
    await expectExit(h);
});

test("abandoned split upload does not keep the helper alive", async (t) => {
    const h = await start(t);
    const status = JSON.parse((await request(h.port, "/status")).body);
    if (!status.ffmpeg || !status.ffprobe) {
        t.skip("ffmpeg and ffprobe are required for the split route");
        return;
    }
    const req = http.request({
        host: "127.0.0.1",
        port: h.port,
        path: "/jobs?piece=1024&limit=1024&ext=mp4",
        method: "POST",
        headers: { Origin: origin, "X-CloudGram": "1", "Content-Length": "100000" },
    });
    req.on("error", () => {});
    req.write("partial upload");
    await delay(600);
    assert.equal((await request(h.port, "/jobs?piece=1024&limit=1024", "POST", "")).status, 409);
    req.destroy();
    await expectExit(h);
});

// The executable cannot inject the fake clock and extractor needed to sweep an active job.

test("invalid idle override falls back to ten minutes", async (t) => {
    const h = await start(t, "1500ms");
    const status = JSON.parse((await request(h.port, "/status")).body);
    assert.equal(status.idleExitMs, 600000);
});
