import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const script = path.join(root, "public/helper/run.ps1");
const source = path.join(root, "public/helper/cloudgram-helper.mjs");
const available = process.platform === "win32" &&
    !spawnSync("powershell.exe", ["-NoProfile", "-Command", "exit 0"], { timeout: 10000 }).error;
const origin = "http://localhost:5173";

async function freePort() {
    const server = net.createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = server.address().port;
    await new Promise((resolve) => server.close(resolve));
    return port;
}

async function fixture() {
    const temp = fs.mkdtempSync(path.join(root, "cloudgram test "));
    const install = path.join(temp, "helper files");
    const startup = path.join(temp, "startup files");
    fs.mkdirSync(install);
    fs.mkdirSync(startup);
    const port = await freePort();
    return { temp, install, startup, port, helper: path.join(install, "cloudgram-helper.mjs"), env: {
        ...process.env, CLOUDGRAM_INSTALL_DIR: install, CLOUDGRAM_STARTUP_DIR: startup,
        CLOUDGRAM_SOURCE_FILE: source, CLOUDGRAM_HELPER_PORT: String(port),
        CLOUDGRAM_HELPER_IDLE_MS: "2000", CLOUDGRAM_ORIGINS: origin, CLOUDGRAM_HELPER_NO_START: "0",
    } };
}

function launch(command, args, env) {
    const child = spawn(command, args, { env, windowsHide: true });
    let output = "";
    child.stdout.on("data", (data) => { output += data; });
    child.stderr.on("data", (data) => { output += data; });
    const done = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => resolve({ code, output }));
    });
    return { child, done };
}

async function finish(proc) {
    let timer;
    try {
        return await Promise.race([proc.done, new Promise((_, reject) => {
            timer = setTimeout(() => { proc.child.kill(); reject(new Error("process timed out")); }, 30000);
        })]);
    } finally { clearTimeout(timer); }
}

async function stop(proc) {
    if (!proc) return;
    if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill();
    await finish(proc);
}

async function waitListening(port, proc) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        if (proc.child.exitCode !== null) throw new Error("listener exited early");
        const connected = await new Promise((resolve) => {
            const socket = net.connect(port, "127.0.0.1");
            socket.once("connect", () => { socket.destroy(); resolve(true); });
            socket.once("error", () => resolve(false));
        });
        if (connected) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("listener did not start");
}

function run(f) {
    return launch("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], f.env);
}

test("runner source and substituted content are ASCII without a BOM", () => {
    const bytes = fs.readFileSync(script);
    const substituted = Buffer.from(bytes.toString("utf8").replaceAll("__CLOUDGRAM_ORIGIN__", "https://example.com"));
    for (const value of [bytes, substituted]) {
        assert.notEqual(value[0], 0xef);
        assert.ok(value.every((byte) => byte < 128));
    }
});

for (const contentType of ["application/octet-stream", "text/plain", "text/plain; charset=utf-8"]) {
    test(`piped runner with ${contentType}`, { skip: !available, timeout: 45000 }, async () => {
        const f = await fixture();
        let proc;
        const server = http.createServer((_req, res) => {
            res.writeHead(200, { "Content-Type": contentType });
            res.end(fs.readFileSync(script, "utf8").replaceAll("__CLOUDGRAM_ORIGIN__", `http://127.0.0.1:${server.address().port}`));
        });
        try {
            const lnk = path.join(f.startup, "CloudGram Helper.lnk");
            const vbs = path.join(f.install, "cloudgram-helper-run.vbs");
            fs.writeFileSync(lnk, "old"); fs.writeFileSync(vbs, "old");
            server.listen(0, "127.0.0.1"); await once(server, "listening");
            proc = launch("powershell.exe", ["-NoProfile", "-Command", "-"], f.env);
            proc.child.stdin.end(`irm http://127.0.0.1:${server.address().port}/run.ps1 | iex\n`);
            const result = await finish(proc);
            assert.equal(result.code, 0, result.output);
            assert.match(result.output, /CloudGram Helper dang chay\./);
            assert.match(result.output, /Da go ban tu chay ngam cu\./);
            assert.deepEqual(fs.readFileSync(f.helper), fs.readFileSync(source));
            assert.equal(fs.existsSync(lnk), false); assert.equal(fs.existsSync(vbs), false);
        } finally {
            await stop(proc);
            await new Promise((resolve) => server.close(resolve));
            fs.rmSync(f.temp, { recursive: true, force: true });
        }
    });
}

for (const kind of ["old", "unknown", "reuse"]) {
    test(`${kind} listener`, { skip: !available, timeout: 45000 }, async () => {
        const f = await fixture();
        let listener, runner;
        try {
            let file = f.helper;
            if (kind === "reuse") fs.copyFileSync(source, file);
            else {
                if (kind === "unknown") file = path.join(f.temp, "other.mjs");
                fs.writeFileSync(file, `import http from 'node:http'; http.createServer((req,res) => { res.setHeader('Content-Type','application/json'); res.end('{}'); }).listen(${f.port}, '127.0.0.1');`);
            }
            listener = launch(process.execPath, [file], { ...f.env, CLOUDGRAM_HELPER_IDLE_MS: "20000" });
            await waitListening(f.port, listener);
            runner = run(f);
            const result = await finish(runner);
            assert.equal(result.code, 0, result.output);
            if (kind === "old") {
                assert.match(result.output, /CloudGram Helper dang chay\./);
                await finish(listener);
                assert.deepEqual(fs.readFileSync(f.helper), fs.readFileSync(source));
            } else {
                assert.match(result.output, kind === "reuse" ? /Helper dang chay san, dung luon\./ : /Cong .* dang duoc dung boi PID/);
                assert.equal(listener.child.exitCode, null);
                assert.equal(listener.child.signalCode, null);
            }
        } finally {
            await stop(runner); await stop(listener);
            fs.rmSync(f.temp, { recursive: true, force: true });
        }
    });
}
