import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import {
    createExtractJob,
    probeExtractHelper,
    HelperError,
    ExtractJob,
} from "../../src/services/extractHelper.js";
import {
    createHelperReader,
    formatOf,
} from "../../src/services/archive/helperReader.js";

process.env.CLOUDGRAM_HELPER_NO_START = "1";
process.env.CLOUDGRAM_ORIGINS = "https://cloudgram.test";
const { startHelper, findExtractors } = await import(
    "../../public/helper/cloudgram-helper.mjs"
);
const base = fs.mkdtempSync(path.join(process.cwd(), ".helper-client-"));
const servers = [];
const fake = {
    id: "7z",
    version: "fake",
    formats: ["7z", "rar"],
    canList: true,
};
async function start(extractors = [fake]) {
    const jobBase = fs.mkdtempSync(path.join(base, "server-"));
    const server = await startHelper({
        port: 0,
        deps: {
            jobBase,
            extractors,
            statfs: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
        },
    });
    server.jobBase = jobBase;
    servers.push(server);
    return server;
}
function client(server, wrapper) {
    return {
        fetch: async (url, init) => {
            const target = new URL(url);
            target.port = server.address().port;
            const send = (next = init) =>
                fetch(target, {
                    ...next,
                    headers: {
                        ...next.headers,
                        Origin: "https://cloudgram.test",
                    },
                });
            return wrapper ? wrapper(target, init, send) : send();
        },
    };
}
const info = { name: "x.7z", size: 1, format: "7z" };
const dirs = (server) =>
    fs.readdirSync(path.join(server.jobBase, "cloudgram-helper-extract"));
after(async () => {
    await Promise.all(
        servers.map(
            (server) =>
                new Promise((resolve) => {
                    server.closeAllConnections?.();
                    server.close(resolve);
                }),
        ),
    );
    fs.rmSync(base, { recursive: true, force: true });
});

test("capability statuses", async () => {
    const server = await start();
    assert.equal((await probeExtractHelper(client(server))).status, "ready");
    const empty = await start([]);
    assert.equal(
        (await probeExtractHelper(client(empty))).status,
        "no_extractor",
    );
    const old = http.createServer((req, res) => {
        res.writeHead(404);
        res.end();
    });
    await new Promise((resolve) => old.listen(0, "127.0.0.1", resolve));
    servers.push(old);
    const oldClient = client(old);
    assert.equal((await probeExtractHelper(oldClient)).status, "outdated");
    const port = old.address().port;
    await new Promise((resolve) => old.close(resolve));
    assert.equal(
        (
            await probeExtractHelper({
                fetch: (url, init) => fetch(`http://127.0.0.1:${port}`, init),
            })
        ).status,
        "unreachable",
    );
});

test("format detection", () => {
    for (const [name, value] of [
        ["a.7Z", "7z"],
        ["a.RAR", "rar"],
        ["a.r00", null],
        ["a.part1.rar", null],
        ["a.part01.rar", null],
        ["a.part2.rar", null],
        ["a.part00.rar", null],
        ["a.zip", null],
    ])
        assert.equal(formatOf(name), value, name);
});

test("close retries busy and network errors and is idempotent", async () => {
    for (const [responses, expected, waits] of [
        [[409, 409, 204], 3, [200, 400]],
        [[404], 1, []],
        [["network", 204], 2, [200]],
        [[409, 409, 409, 409, 409, 409], 6, [200, 400, 800, 1600, 3200]],
    ]) {
        let calls = 0;
        const delays = [];
        const job = new ExtractJob(
            { jobId: "id", token: "token" },
            {
                fetch: async () => {
                    const response = responses[calls++];
                    if (response === "network") throw new Error("offline");
                    return { status: response };
                },
                setTimeout: (fn, ms) => {
                    if (ms !== 6300) {
                        delays.push(ms);
                        return setTimeout(fn, 0);
                    }
                    return setTimeout(fn, ms);
                },
                clearTimeout,
            },
        );
        await job.close();
        await job.close();
        assert.equal(calls, expected);
        assert.deepEqual(delays, waits);
    }
});

test("close respects its deadline when fetch never settles", async () => {
    const job = new ExtractJob(
        { jobId: "id", token: "token" },
        {
            fetch: () => new Promise(() => {}),
            setTimeout: (fn) => setTimeout(fn, 0),
            clearTimeout,
        },
    );
    await job.close();
    await job.close();
});

test("real error responses and idempotent close", async () => {
    const empty = await start([]);
    await assert.rejects(createExtractJob(info, client(empty)), {
        code: "no_extractor",
        detail: "no_extractor",
    });
    const server = await start();
    const jobs = [];
    for (let i = 0; i < 3; i++)
        jobs.push(await createExtractJob(info, client(server)));
    await assert.rejects(createExtractJob(info, client(server)), {
        code: "helper_busy",
    });
    await Promise.all(jobs.map((job) => job.close()));
    await jobs[0].close();
    const broken = await createExtractJob(info, client(server));
    broken.deps.fetch = () => Promise.reject(new Error("offline"));
    await broken.close();
    await broken.close();
});

test("multi-chunk, resync and retry", async () => {
    const server = await start();
    let puts = 0;
    let resync = false;
    let retry = false;
    const deps = client(server, async (url, init, send) => {
        if (init.method === "PUT") {
            puts++;
            if (!retry) {
                retry = true;
                return new Response("", { status: 500 });
            }
            if (!resync) {
                resync = true;
                await send();
                return new Response(
                    JSON.stringify({ received: init.body.size }),
                    { status: 409 },
                );
            }
        }
        return send();
    });
    const blob = new Blob([new Uint8Array(20 * 1024 * 1024)]);
    const job = await createExtractJob({ ...info, size: blob.size }, deps);
    const progress = [];
    await job.upload(blob, { onProgress: ({ sent }) => progress.push(sent) });
    assert.ok(puts > 3);
    assert.ok(
        progress.every((value, i) => i === 0 || value >= progress[i - 1]),
    );
    assert.equal(progress.at(-1), blob.size);
    await job.run();
    await assert.rejects(
        job.waitReady(),
        (error) => error instanceof HelperError,
    );
    await job.close();
});

test("abort upload removes its directory", async () => {
    const server = await start();
    const controller = new AbortController();
    const job = await createExtractJob(
        { ...info, size: 20 * 1024 * 1024 },
        client(server),
    );
    await assert.rejects(
        job.upload(new Blob([new Uint8Array(20 * 1024 * 1024)]), {
            signal: controller.signal,
            onProgress: () => controller.abort(),
        }),
        { name: "AbortError", code: "aborted" },
    );
    assert.deepEqual(dirs(server), []);
});

test("real archive readers and passwords", async (t) => {
    const extractors = await findExtractors();
    if (!extractors.some((item) => item.canList))
        return t.skip("7-Zip unavailable");
    const server = await start(extractors);
    for (const [name, password, expected] of [
        ["test.7z", undefined, "ok"],
        ["test.rar", undefined, "ok"],
        ["enc.7z", undefined, "zip_password"],
        ["enc.7z", "1234", "ok"],
        ["enc.7z", "wrong", "zip_password"],
        ["enchdr.7z", undefined, "zip_password"],
        ["enchdr.7z", "1234", "ok"],
    ]) {
        await t.test(`${name} ${password || "none"}`, async () => {
            const blob = new Blob([
                fs.readFileSync(`server/test/fixtures/extractor/${name}`),
            ]);
            const reader = createHelperReader(
                { blob, dispose() {} },
                {
                    name,
                    format: formatOf(name),
                    password,
                    deps: client(server),
                },
            );
            try {
                if (expected !== "ok") {
                    await assert.rejects(reader.list(), { code: expected });
                    return;
                }
                const entries = await reader.list();
                const files = entries.filter((entry) => !entry.directory);
                assert.equal(files.length, 2);
                for (const entry of files) {
                    const bytes = await new Response(
                        reader.extract(entry.id),
                    ).text();
                    assert.equal(
                        bytes.trim(),
                        entry.name.endsWith("a.txt") ? "hello" : "xin chao",
                    );
                    assert.equal(
                        new TextEncoder().encode(bytes).length,
                        entry.size,
                    );
                }
            } finally {
                await reader.close();
            }
        });
    }
});
