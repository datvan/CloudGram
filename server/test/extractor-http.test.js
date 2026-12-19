import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";

process.env.CLOUDGRAM_HELPER_NO_START = "1";
process.env.CLOUDGRAM_ORIGINS = "https://cloudgram.test";
const { startHelper } = await import(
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
