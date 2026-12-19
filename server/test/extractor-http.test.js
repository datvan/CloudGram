import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";

process.env.CLOUDGRAM_HELPER_NO_START = "1";
process.env.CLOUDGRAM_ORIGINS = "https://cloudgram.test";
const { startHelper, findExtractors } = await import(
    "../../public/helper/cloudgram-helper.mjs"
);
const base = fs.mkdtempSync(path.join(process.cwd(), ".extract-test-"));
const servers = [];
let clock = Date.now();
let free = 100 * 1024 ** 3;
const extractor = {
    id: "7z",
    version: "fake",
    formats: ["7z", "rar"],
    canList: true,
};
async function start(extractors = [extractor]) {
    const server = await startHelper({
        port: 0,
        deps: {
            jobBase: base,
            extractors,
            now: () => clock,
            statfs: () => ({ bavail: free, bsize: 1 }),
        },
    });
    servers.push(server);
    return server;
}
after(async () => {
    await Promise.all(
        servers.map(
            (server) => new Promise((resolve) => server.close(resolve)),
        ),
    );
    fs.rmSync(base, { recursive: true, force: true });
});
async function request(server, url, options = {}) {
    const headers = {
        Origin: "https://cloudgram.test",
        "X-CloudGram": "1",
        ...options.headers,
    };
    const response = await fetch(
        `http://127.0.0.1:${server.address().port}${url}`,
        { ...options, headers },
    );
    const text = await response.text();
    return {
        status: response.status,
        headers: response.headers,
        body: text ? JSON.parse(text) : null,
        text,
    };
}
async function create(server, size = 9) {
    return request(server, "/extract/jobs", {
        method: "POST",
        body: JSON.stringify({ name: "a.7z", size, format: "7z" }),
    });
}
function put(server, id, token, offset, data, headers = {}) {
    return request(server, `/extract/jobs/${id}/source?offset=${offset}`, {
        method: "PUT",
        headers: { ...(token ? { "X-Job-Token": token } : {}), ...headers },
        body: data,
    });
}
const root = () => path.join(base, "cloudgram-helper-extract");

async function startFake(runExtractor) {
    const server = await startHelper({
        port: 0,
        deps: {
            jobBase: base,
            extractors: [extractor],
            statfs: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
            runExtractor,
        },
    });
    servers.push(server);
    return server;
}
const listingText = fs.readFileSync(
    "server/test/fixtures/extractor/list-7z-plain.txt",
    "utf8",
);
async function action(server, job, suffix = "", method = "GET", body) {
    return request(server, `/extract/jobs/${job.jobId}${suffix}`, {
        method,
        headers: { "X-Job-Token": job.token },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
}
async function uploaded(server) {
    const { body: job } = await create(server, 3);
    await put(server, job.jobId, job.token, 0, "abc");
    return job;
}
async function finished(server, job) {
    for (let i = 0; i < 300; i++) {
        const response = await action(server, job);
        if (["ready", "failed"].includes(response.body.state))
            return response.body;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("job did not finish");
}

test("disk reserve after listing stops extraction", async () => {
    let calls = 0;
    const server = await startHelper({
        port: 0,
        deps: {
            jobBase: base,
            extractors: [extractor],
            statfs: () => ({
                bavail: ++calls === 1 ? 2 * 1024 ** 3 : 1024 ** 3,
                bsize: 1,
            }),
            runExtractor: async () => ({ code: 0, stdout: listingText }),
        },
    });
    servers.push(server);
    const job = await uploaded(server);
    await action(server, job, "/run", "POST", {});
    const result = await finished(server, job);
    assert.equal(result.error.code, "too_large");
    assert.equal(result.error.message, "not enough free disk space");
    assert.equal(calls, 2);
});

test("directory flood aborts an active extractor at the traversal limit", async () => {
    let aborted = false;
    const server = await startHelper({
        port: 0,
        deps: {
            jobBase: base,
            extractors: [extractor],
            statfs: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
            opendir: async (dir) => ({
                path: dir,
                async *[Symbol.asyncIterator]() {
                    for (let i = 0; i < 20001; i++) yield { name: String(i) };
                },
            }),
            lstat: async () => ({
                isDirectory: () => false,
                isFile: () => true,
                size: 0,
            }),
            runExtractor: async (spec, options) => {
                if (spec.args[0] === "l")
                    return { code: 0, stdout: listingText };
                return new Promise((resolve, reject) => {
                    options.signal.addEventListener(
                        "abort",
                        () => {
                            aborted = true;
                            reject(options.signal.reason);
                        },
                        { once: true },
                    );
                });
            },
        },
    });
    servers.push(server);
    const job = await uploaded(server);
    await action(server, job, "/run", "POST", {});
    assert.equal((await finished(server, job)).error.code, "too_large");
    assert.equal(aborted, true);
});

test("run rejects password framing characters", async () => {
    let calls = 0;
    const server = await startFake(async () => {
        calls++;
    });
    const job = await uploaded(server);
    const response = await action(server, job, "/run", "POST", {
        password: "a\nb",
    });
    assert.equal(response.status, 400);
    assert.equal(response.body.error.code, "password_chars");
    assert.equal(calls, 0);
});

test("stale extraction directories are recovered without removing fresh ones", async () => {
    fs.mkdirSync(root(), { recursive: true });
    const old = path.join(root(), "old-recovery");
    const fresh = path.join(root(), "fresh-recovery");
    fs.mkdirSync(old);
    fs.mkdirSync(fresh);
    const past = new Date(Date.now() - 11 * 60000);
    fs.utimesSync(old, past, past);
    await start();
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(fresh), true);
    fs.rmSync(fresh, { recursive: true, force: true });
});

test("delete while a run body is streaming cannot restart the job", async () => {
    let calls = 0;
    const server = await startFake(async () => {
        calls++;
    });
    const before = new Set(fs.readdirSync(root()));
    const job = await uploaded(server);
    const dirs = fs.readdirSync(root()).filter((dir) => !before.has(dir));
    let finishBody;
    let started;
    const startedPromise = new Promise((resolve) => {
        started = resolve;
    });
    const response = new Promise((resolve, reject) => {
        const req = http.request(
            {
                host: "127.0.0.1",
                port: server.address().port,
                path: `/extract/jobs/${job.jobId}/run`,
                method: "POST",
                headers: {
                    Origin: "https://cloudgram.test",
                    "X-CloudGram": "1",
                    "X-Job-Token": job.token,
                    "Content-Length": "2",
                },
            },
            (res) => {
                res.resume();
                res.on("end", () => resolve(res.statusCode));
            },
        );
        req.on("error", reject);
        req.write("{", started);
        finishBody = () => req.end("}");
    });
    await startedPromise;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal((await action(server, job, "", "DELETE")).status, 204);
    finishBody();
    assert.equal(await response, 404);
    assert.equal(calls, 0);
    for (const dir of dirs)
        assert.equal(fs.existsSync(path.join(root(), dir)), false);
});

test("stalled uploads expire, release slots and allow retry", async () => {
    const server = await startHelper({
        port: 0,
        deps: {
            jobBase: base,
            extractors: [extractor],
            statfs: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
            putIdleMs: 50,
            putMaxMs: 500,
        },
    });
    servers.push(server);
    const jobs = [];
    for (let i = 0; i < 3; i++) jobs.push((await create(server, 4)).body);
    const stalled = jobs.map(
        (job) =>
            new Promise((resolve) => {
                const req = http.request(
                    {
                        host: "127.0.0.1",
                        port: server.address().port,
                        path: `/extract/jobs/${job.jobId}/source?offset=0`,
                        method: "PUT",
                        headers: {
                            Origin: "https://cloudgram.test",
                            "X-CloudGram": "1",
                            "X-Job-Token": job.token,
                            "Content-Length": "4",
                        },
                    },
                    (res) => {
                        res.resume();
                        res.on("end", resolve);
                    },
                );
                req.on("error", resolve);
                req.write("ab");
            }),
    );
    await Promise.all(stalled);
    for (const job of jobs) {
        assert.equal((await action(server, job)).body.received, 0);
        assert.equal(
            (await put(server, job.jobId, job.token, 0, "abcd")).status,
            200,
        );
        assert.equal((await action(server, job, "", "DELETE")).status, 204);
    }
    assert.equal((await create(server, 4)).status, 201);
});

test("sweeper reclaims three stuck uploads after fifteen minutes", async () => {
    let now = Date.now();
    const server = await startHelper({
        port: 0,
        deps: {
            jobBase: base,
            extractors: [extractor],
            statfs: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
            now: () => now,
            putIdleMs: 60000,
        },
    });
    servers.push(server);
    const jobs = [];
    for (let i = 0; i < 3; i++) jobs.push((await create(server, 4)).body);
    const requests = jobs.map(
        (job) =>
            new Promise((resolve) => {
                const req = http.request(
                    {
                        host: "127.0.0.1",
                        port: server.address().port,
                        path: `/extract/jobs/${job.jobId}/source?offset=0`,
                        method: "PUT",
                        headers: {
                            Origin: "https://cloudgram.test",
                            "X-CloudGram": "1",
                            "X-Job-Token": job.token,
                            "Content-Length": "4",
                        },
                    },
                    (res) => {
                        res.resume();
                        res.on("end", resolve);
                    },
                );
                req.on("error", resolve);
                req.write("ab");
            }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    now += 15 * 60000;
    server.sweepExtractJobs();
    await Promise.all(requests);
    assert.equal((await create(server, 4)).status, 201);
});

test("synchronous shutdown kills a running extractor and removes its directory", async () => {
    let childReady;
    const ready = new Promise((resolve) => {
        childReady = resolve;
    });
    const child = { pid: 12345 };
    let kills = 0;
    const server = await startHelper({
        port: 0,
        deps: {
            jobBase: base,
            extractors: [extractor],
            statfs: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
            killExtractor: (value) => {
                assert.equal(value, child);
                kills++;
            },
            runExtractor: (spec, options) =>
                new Promise((resolve, reject) => {
                    options.onChild(child);
                    options.signal.addEventListener(
                        "abort",
                        () => reject(options.signal.reason),
                        { once: true },
                    );
                    childReady();
                }),
        },
    });
    servers.push(server);
    const before = new Set(fs.readdirSync(root()));
    const job = await uploaded(server);
    await action(server, job, "/run", "POST", {});
    await ready;
    const dirs = fs.readdirSync(root()).filter((dir) => !before.has(dir));
    server.cleanupExtractJobs();
    assert.equal(kills, 1);
    for (const dir of dirs)
        assert.equal(fs.existsSync(path.join(root(), dir)), false);
});

test("fake extraction reaches ready without exposing password", async () => {
    const specs = [];
    let outDir;
    const server = await startFake(async (spec, options) => {
        specs.push(spec);
        if (spec.args[0] === "l") return { code: 0, stdout: listingText };
        outDir = options.outDir;
        fs.mkdirSync(path.join(outDir, "sub"));
        fs.writeFileSync(path.join(outDir, "a.txt"), "1234567");
        fs.writeFileSync(path.join(outDir, "sub", "b.txt"), "1234567890");
        return { code: 0, stdout: "" };
    });
    const job = await uploaded(server);
    const response = await action(server, job, "/run", "POST", {
        password: "secret-example",
    });
    assert.equal(response.status, 202);
    const result = await finished(server, job);
    assert.equal(result.state, "ready");
    assert.deepEqual(result.entries, [
        { id: 0, path: "sub", size: 0, isDir: true },
        { id: 1, path: "a.txt", size: 7, isDir: false },
        { id: 2, path: "sub/b.txt", size: 10, isDir: false },
    ]);
    assert.equal(fs.existsSync(path.join(outDir, "..", "archive")), false);
    assert.equal(fs.existsSync(path.join(outDir, "a.txt")), true);
    assert.equal(
        JSON.stringify([response, result, specs]).includes("secret-example"),
        false,
    );
    assert.equal(
        (await action(server, job, "/run", "POST", {})).body.error.code,
        "already_run",
    );
});

for (const [name, text, code] of [
    [
        "unsafe path",
        listingText.replace("Path = a.txt", "Path = ../a.txt"),
        "unsafe_path",
    ],
    ["link", listingText.replace("Attributes = A", "Attributes = l"), "link"],
    [
        "entry limit",
        listingText.split("----------")[0] +
            "----------\n" +
            Array.from(
                { length: 5001 },
                (_, i) => `Path = f${i}\nSize = 0`,
            ).join("\n\n"),
        "too_many_entries",
    ],
]) {
    test(`hostile listing: ${name}`, async () => {
        let calls = 0;
        const server = await startFake(async () => {
            calls++;
            return { code: 0, stdout: text };
        });
        const job = await uploaded(server);
        await action(server, job, "/run", "POST", {});
        const result = await finished(server, job);
        assert.equal(result.error.code, code);
        assert.equal(calls, 1);
    });
}

test("running job enforces busy, incomplete, abort and live size limit", async () => {
    let outDir;
    let aborted = false;
    const server = await startFake(async (spec, options) => {
        if (spec.args[0] === "l") return { code: 0, stdout: listingText };
        outDir = options.outDir;
        fs.writeFileSync(
            path.join(outDir, "huge"),
            Buffer.alloc(1024 ** 2 + 100),
        );
        return new Promise((resolve, reject) => {
            options.signal.addEventListener(
                "abort",
                () => {
                    aborted = true;
                    reject(options.signal.reason);
                },
                { once: true },
            );
        });
    });
    const job = await uploaded(server);
    const { body: incomplete } = await create(server, 3);
    assert.equal(
        (await action(server, incomplete, "/run", "POST", {})).body.error.code,
        "incomplete",
    );
    await action(server, job, "/run", "POST", {});
    assert.equal(
        (await request(server, "/extract/capabilities")).body.busy,
        true,
    );
    await put(server, incomplete.jobId, incomplete.token, 0, "abc");
    assert.equal(
        (await action(server, incomplete, "/run", "POST", {})).body.error.code,
        "helper_busy",
    );
    const result = await finished(server, job);
    assert.equal(result.error.code, "too_large");
    assert.equal(aborted, true);
    assert.deepEqual(fs.readdirSync(outDir), []);
});

test("delete aborts a hanging extraction", async () => {
    let outDir;
    let aborted = false;
    const server = await startFake(async (spec, options) => {
        if (spec.args[0] === "l") return { code: 0, stdout: listingText };
        outDir = options.outDir;
        return new Promise((resolve, reject) => {
            options.signal.addEventListener(
                "abort",
                () => {
                    aborted = true;
                    reject(options.signal.reason);
                },
                { once: true },
            );
        });
    });
    const job = await uploaded(server);
    await action(server, job, "/run", "POST", {});
    assert.equal((await action(server, job, "", "DELETE")).status, 204);
    assert.equal(aborted, true);
    assert.equal(fs.existsSync(path.dirname(outDir)), false);
});

test("capabilities and preflight", async () => {
    const server = await start();
    const result = await request(server, "/extract/capabilities");
    assert.deepEqual(result.body, {
        protocol: 1,
        formats: { "7z": true, rar: true },
        extractors: [extractor],
        limits: {
            maxEntries: 5000,
            maxTotalBytes: 4294967296,
            maxArchiveBytes: 8589934592,
            chunkSize: 8388608,
        },
        busy: false,
    });
    const options = await request(server, "/extract/jobs", {
        method: "OPTIONS",
    });
    assert.match(options.headers.get("access-control-allow-methods"), /PUT/);
    assert.match(
        options.headers.get("access-control-allow-headers"),
        /X-Job-Token/,
    );
    assert.match(options.headers.get("access-control-allow-headers"), /Range/);
    assert.equal(
        options.headers.get("access-control-expose-headers"),
        "Content-Length, Content-Range, Accept-Ranges",
    );
});

test("no selectable extractor", async () => {
    const server = await start([
        { id: "unrar", version: "fake", formats: ["rar"], canList: false },
    ]);
    const response = await create(server);
    assert.equal(response.status, 422);
    assert.equal(response.body.error.code, "no_extractor");
});

test("uploads, retries, offsets, tokens and deletion", async () => {
    const server = await start();
    const before = new Set(fs.readdirSync(root()));
    const created = await create(server);
    assert.equal(created.status, 201);
    const { jobId, token } = created.body;
    const dir = path.join(
        root(),
        fs.readdirSync(root()).find((name) => !before.has(name)),
    );
    const responses = [];
    responses.push(await put(server, jobId, token, 0, "abc"));
    responses.push(await put(server, jobId, token, 3, "def"));
    responses.push(await put(server, jobId, token, 3, "def"));
    assert.equal(responses[2].body.received, 6);
    responses.push(await put(server, jobId, token, 8, "x"));
    assert.equal(responses.at(-1).status, 409);
    assert.equal(responses.at(-1).body.received, 6);
    responses.push(await put(server, jobId, token, 5, "xyz"));
    assert.equal(responses.at(-1).status, 409);
    responses.push(await put(server, jobId, token, 6, "ghij"));
    assert.equal(responses.at(-1).status, 413);
    responses.push(await put(server, jobId, token, 6, "ghi"));
    assert.equal(responses.at(-1).body.received, 9);
    assert.equal(
        fs.readFileSync(path.join(dir, "archive"), "utf8"),
        "abcdefghi",
    );
    responses.push(await put(server, jobId, "wrong", 9, ""));
    assert.equal(responses.at(-1).status, 403);
    responses.push(await put(server, jobId, null, 9, ""));
    assert.equal(responses.at(-1).status, 403);
    responses.push(await put(server, "unknown", token, 0, ""));
    assert.equal(responses.at(-1).status, 404);
    responses.push(await put(server, jobId, token, 9, Buffer.alloc(8388609)));
    assert.equal(responses.at(-1).status, 413);
    const deleted = await request(server, `/extract/jobs/${jobId}`, {
        method: "DELETE",
        headers: { "X-Job-Token": token },
    });
    assert.equal(deleted.status, 204);
    assert.equal(fs.existsSync(dir), false);
    for (const response of [...responses, deleted])
        assert.equal(response.text.includes(token), false);
});

test("security checks", async () => {
    const server = await start();
    assert.equal(
        (
            await request(server, "/extract/capabilities", {
                headers: { Origin: "https://evil.test" },
            })
        ).status,
        403,
    );
    assert.equal(
        (
            await request(server, "/extract/capabilities", {
                headers: { "X-CloudGram": "0" },
            })
        ).status,
        403,
    );
    const badHost = await new Promise((resolve, reject) => {
        const req = http.get(
            {
                host: "127.0.0.1",
                port: server.address().port,
                path: "/extract/capabilities",
                headers: {
                    Host: "evil.test",
                    Origin: "https://cloudgram.test",
                    "X-CloudGram": "1",
                },
            },
            (res) => {
                res.resume();
                resolve(res.statusCode);
            },
        );
        req.on("error", reject);
    });
    assert.equal(badHost, 403);
});

test("job and disk limits", async () => {
    const server = await start();
    assert.equal((await create(server, 8589934593)).status, 413);
    free = 1;
    assert.equal((await create(server)).status, 413);
    free = 100 * 1024 ** 3;
    for (let i = 0; i < 3; i++)
        assert.equal((await create(server)).status, 201);
    assert.equal((await create(server)).status, 429);
});

test("idle and absolute expiry", async () => {
    const server = await start();
    const before = new Set(fs.readdirSync(root()));
    const { body: job } = await create(server);
    const dir = path.join(
        root(),
        fs.readdirSync(root()).find((name) => !before.has(name)),
    );
    clock += 30 * 60000;
    server.sweepExtractJobs();
    assert.equal(fs.existsSync(dir), false);
    assert.equal(
        (await put(server, job.jobId, job.token, 0, "abc")).status,
        404,
    );
    const { body: absolute } = await create(server);
    for (let i = 0; i < 12; i++) {
        clock += 29 * 60000;
        assert.equal(
            (await put(server, absolute.jobId, absolute.token, 0, "")).status,
            200,
        );
    }
    clock += 12 * 60000;
    server.sweepExtractJobs();
    assert.equal(
        (await put(server, absolute.jobId, absolute.token, 0, "")).status,
        404,
    );
});

test("hanging listing times out", async () => {
    const server = await startHelper({
        port: 0,
        deps: {
            jobBase: base,
            extractors: [extractor],
            statfs: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
            listTimeoutMs: 30,
            runExtractor: () => new Promise(() => {}),
        },
    });
    servers.push(server);
    const job = await uploaded(server);
    await action(server, job, "/run", "POST", {});
    assert.equal((await finished(server, job)).error.code, "timeout");
});

test("real extractor fixture integration", async (t) => {
    const extractors = await findExtractors();
    if (!extractors.some((item) => item.canList))
        return t.skip("7-Zip unavailable");
    const server = await start(extractors);
    for (const [name, password, expected] of [
        ["test.7z", undefined, "ready"],
        ["test.rar", undefined, "ready"],
        ["enc.7z", "1234", "ready"],
        ["enc.7z", "wrong", "wrong_password"],
        ["enc.7z", undefined, "needs_password"],
        ["enchdr.7z", undefined, "needs_password"],
        ["solid.7z", undefined, "ready"],
    ]) {
        await t.test(`${name} ${expected}`, async () => {
            const data = fs.readFileSync(
                `server/test/fixtures/extractor/${name}`,
            );
            const created = await request(server, "/extract/jobs", {
                method: "POST",
                body: JSON.stringify({
                    name,
                    size: data.length,
                    format: name.endsWith(".rar") ? "rar" : "7z",
                }),
            });
            assert.equal(created.status, 201);
            const job = created.body;
            const split = Math.floor(data.length / 2);
            await put(server, job.jobId, job.token, 0, data.subarray(0, split));
            await put(
                server,
                job.jobId,
                job.token,
                split,
                data.subarray(split),
            );
            const started = Date.now();
            await action(
                server,
                job,
                "/run",
                "POST",
                password ? { password } : {},
            );
            const result = await finished(server, job);
            if (name === "enchdr.7z") assert.ok(Date.now() - started < 10000);
            assert.equal(
                result.state === "failed" ? result.error.code : result.state,
                expected,
            );
            if (result.state === "ready") {
                const expectedEntries =
                    name === "test.rar"
                        ? [
                              ["src/a.txt", 7, false],
                              ["src/sub/b.txt", 10, false],
                              ["src/sub", 0, true],
                          ]
                        : [
                              ["sub", 0, true],
                              ["a.txt", 7, false],
                              ["sub/b.txt", 10, false],
                          ];
                assert.deepEqual(
                    result.entries.map(({ path, size, isDir }) => [
                        path,
                        size,
                        isDir,
                    ]),
                    expectedEntries,
                );
            }
            await action(server, job, "", "DELETE");
        });
    }
});

async function download(server, job, id, options = {}) {
    return fetch(
        `http://127.0.0.1:${server.address().port}/extract/jobs/${
            job.jobId
        }/files/${id}`,
        {
            ...options,
            headers: {
                Origin: "https://cloudgram.test",
                "X-CloudGram": "1",
                "X-Job-Token": job.token,
                ...options.headers,
            },
        },
    );
}

async function readyFake() {
    let outDir;
    const server = await startFake(async (spec, options) => {
        if (spec.args[0] === "l") return { code: 0, stdout: listingText };
        outDir = options.outDir;
        fs.mkdirSync(path.join(outDir, "sub"));
        fs.writeFileSync(path.join(outDir, "a.txt"), "1234567");
        fs.writeFileSync(path.join(outDir, "sub", "b.txt"), "1234567890");
        return { code: 0, stdout: "" };
    });
    const job = await uploaded(server);
    assert.equal((await download(server, job, 1)).status, 409);
    await action(server, job, "/run", "POST", {});
    assert.equal((await finished(server, job)).state, "ready");
    return { server, job, outDir };
}

test("verified files support downloads, ranges, HEAD and authorization", async () => {
    const { server, job } = await readyFake();
    const full = await download(server, job, 1);
    assert.equal(full.status, 200);
    assert.equal(await full.text(), "1234567");
    for (const [name, value] of Object.entries({
        "content-length": "7",
        "accept-ranges": "bytes",
        "content-type": "application/octet-stream",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-disposition": "attachment",
    }))
        assert.equal(full.headers.get(name), value);
    for (const [range, expected, contentRange] of [
        ["bytes=2-5", "3456", "bytes 2-5/7"],
        ["bytes=-3", "567", "bytes 4-6/7"],
        ["bytes=3-", "4567", "bytes 3-6/7"],
    ]) {
        const response = await download(server, job, 1, {
            headers: { Range: range },
        });
        assert.equal(response.status, 206);
        assert.equal(response.headers.get("content-range"), contentRange);
        assert.equal(
            response.headers.get("content-length"),
            String(expected.length),
        );
        assert.equal(await response.text(), expected);
    }
    for (const range of [
        "bytes=100-",
        "bytes=0-1,3-4",
        "bytes=-",
        "bytes=-0",
    ]) {
        const response = await download(server, job, 1, {
            headers: { Range: range },
        });
        assert.equal(response.status, 416);
        assert.equal(response.headers.get("content-range"), "bytes */7");
    }
    const head = await download(server, job, 1, {
        method: "HEAD",
        headers: { Range: "bytes=2-5" },
    });
    assert.equal(head.status, 206);
    assert.equal(head.headers.get("content-length"), "4");
    assert.equal(await head.text(), "");
    for (const id of ["0", "100", "01", "1.5", "-1"])
        assert.equal((await download(server, job, id)).status, 404);
    for (const token of ["wrong", ""])
        assert.equal(
            (
                await download(server, job, 1, {
                    headers: { "X-Job-Token": token },
                })
            ).status,
            403,
        );
    const missingToken = await fetch(
        `http://127.0.0.1:${server.address().port}/extract/jobs/${
            job.jobId
        }/files/1`,
        { headers: { Origin: "https://cloudgram.test", "X-CloudGram": "1" } },
    );
    assert.equal(missingToken.status, 403);
    assert.equal(
        (
            await request(server, `/extract/jobs/${job.jobId}/done`, {
                method: "POST",
            })
        ).status,
        403,
    );
    await action(server, job, "", "DELETE");
});

test("changed files and symlinks are refused", async (t) => {
    const { server, job, outDir } = await readyFake();
    const file = path.join(outDir, "a.txt");
    fs.writeFileSync(file, "larger than verified");
    assert.equal((await download(server, job, 1)).status, 409);
    await t.test("symlink replacement", async (t) => {
        fs.unlinkSync(file);
        try {
            fs.symlinkSync(path.join(outDir, "sub", "b.txt"), file);
        } catch (error) {
            if (["EPERM", "EACCES", "ENOSYS"].includes(error.code))
                return t.skip("symlinks unavailable");
            throw error;
        }
        assert.equal((await download(server, job, 1)).status, 409);
    });
    const dir = path.dirname(outDir);
    assert.equal((await action(server, job, "/done", "POST")).status, 204);
    assert.equal(fs.existsSync(dir), false);
});

test("deleting during a download leaves the helper responsive", async () => {
    const size = 16 * 1024 * 1024;
    const text = listingText.replace("Size = 7", `Size = ${size}`);
    const server = await startFake(async (spec, options) => {
        if (spec.args[0] === "l") return { code: 0, stdout: text };
        fs.mkdirSync(path.join(options.outDir, "sub"));
        fs.writeFileSync(
            path.join(options.outDir, "a.txt"),
            Buffer.alloc(size),
        );
        fs.writeFileSync(
            path.join(options.outDir, "sub", "b.txt"),
            "1234567890",
        );
        return { code: 0, stdout: "" };
    });
    const job = await uploaded(server);
    await action(server, job, "/run", "POST", {});
    assert.equal((await finished(server, job)).state, "ready");
    const response = await download(server, job, 1);
    assert.equal(response.status, 200);
    assert.equal((await action(server, job, "", "DELETE")).status, 204);
    await response.arrayBuffer().catch(() => {});
    assert.equal((await request(server, "/extract/capabilities")).status, 200);
});

test("real fixture file downloads", async (t) => {
    const extractors = await findExtractors();
    if (!extractors.some((item) => item.canList))
        return t.skip("7-Zip unavailable");
    const server = await start(extractors);
    for (const name of ["test.7z", "test.rar"]) {
        await t.test(name, async () => {
            const data = fs.readFileSync(
                `server/test/fixtures/extractor/${name}`,
            );
            const before = new Set(fs.readdirSync(root()));
            const { body: job } = await request(server, "/extract/jobs", {
                method: "POST",
                body: JSON.stringify({
                    name,
                    size: data.length,
                    format: name.slice(-2) === "7z" ? "7z" : "rar",
                }),
            });
            const dir = path.join(
                root(),
                fs.readdirSync(root()).find((item) => !before.has(item)),
            );
            const split = Math.floor(data.length / 2);
            await put(server, job.jobId, job.token, 0, data.subarray(0, split));
            await put(
                server,
                job.jobId,
                job.token,
                split,
                data.subarray(split),
            );
            await action(server, job, "/run", "POST", {});
            const result = await finished(server, job);
            assert.equal(result.state, "ready");
            for (const entry of result.entries.filter((item) => !item.isDir)) {
                const response = await download(server, job, entry.id);
                assert.equal(response.status, 200);
                assert.equal(
                    (await response.text()).trim(),
                    entry.path.endsWith("a.txt") ? "hello" : "xin chao",
                );
                const ranged = await download(server, job, entry.id, {
                    headers: { Range: "bytes=0-1" },
                });
                assert.equal(ranged.status, 206);
                assert.equal(
                    await ranged.text(),
                    entry.path.endsWith("a.txt") ? "he" : "xi",
                );
            }
            assert.equal((await action(server, job, "", "DELETE")).status, 204);
            assert.equal(fs.existsSync(dir), false);
        });
    }
});
