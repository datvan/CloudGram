import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(
    new URL("../../public/helper/cloudgram-helper.mjs", import.meta.url),
);
const available = ["ffmpeg", "ffprobe"].every(
    (x) => spawnSync(x, ["-version"], { stdio: "ignore" }).status === 0,
);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function start(t, env = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "convert-test-"));
    const listener = net.createServer();
    await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const port = listener.address().port;
    await new Promise((resolve) => listener.close(resolve));
    const child = spawn(process.execPath, [helper], {
        env: {
            ...process.env,
            CLOUDGRAM_HELPER_NO_START: "0",
            CLOUDGRAM_CONVERT_ENCODER: "cpu",
            CLOUDGRAM_HELPER_PORT: String(port),
            TMPDIR: dir,
            TEMP: dir,
            TMP: dir,
            ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
    let errors = "";
    child.stderr.on("data", (d) => {
        errors += d;
    });
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill();
            await new Promise((resolve) => child.once("exit", resolve));
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });
    await Promise.race([
        new Promise((resolve) => child.stdout.once("data", resolve)),
        new Promise((_, reject) =>
            child.once("exit", () => reject(new Error(errors))),
        ),
    ]);
    return { port, dir, child };
}
function call(s, method, url, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                host: "127.0.0.1",
                port: s.port,
                path: url,
                method,
                headers: {
                    Origin: "http://localhost:5173",
                    "X-CloudGram": "1",
                    ...headers,
                },
            },
            (res) => {
                const chunks = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () => {
                    const text = Buffer.concat(chunks).toString();
                    resolve({
                        status: res.statusCode,
                        body: text ? JSON.parse(text) : null,
                    });
                });
            },
        );
        req.on("error", reject);
        req.end(body);
    });
}
function playRequest(s, url, options = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            { host: "127.0.0.1", port: s.port, path: url, ...options },
            (res) => {
                const chunks = [];
                res.on("data", (chunk) => chunks.push(chunk));
                res.on("end", () =>
                    resolve({
                        status: res.statusCode,
                        headers: res.headers,
                        body: Buffer.concat(chunks),
                    }),
                );
                res.on("error", reject);
            },
        );
        req.on("error", reject);
        req.end();
    });
}
const create = (s, size, ext = "mpg") =>
    call(
        s,
        "POST",
        "/convert/jobs",
        JSON.stringify({ name: "../../evil", size, ext }),
    );
const route = (job, suffix = "") => `/convert/jobs/${job.jobId}${suffix}`;
const auth = (job) => ({ "X-Job-Token": job.token });
function source(s) {
    const file = path.join(s.dir, "input.mpg");
    const result = spawnSync("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=duration=2:size=160x120:rate=15",
        "-f",
        "lavfi",
        "-i",
        "sine=duration=2",
        "-c:v",
        "mpeg2video",
        "-c:a",
        "mp2",
        file,
    ]);
    assert.equal(result.status, 0, result.stderr.toString());
    return fs.readFileSync(file);
}
async function upload(s, job, data) {
    const mid = Math.floor(data.length / 2);
    assert.equal(
        (
            await call(
                s,
                "PUT",
                route(job, "/source?offset=0"),
                data.subarray(0, mid),
                auth(job),
            )
        ).body.received,
        mid,
    );
    assert.equal(
        (
            await call(
                s,
                "PUT",
                route(job, `/source?offset=${mid}`),
                data.subarray(mid),
                auth(job),
            )
        ).body.received,
        data.length,
    );
}
async function poll(s, job) {
    for (let i = 0; i < 200; i++) {
        const result = await call(s, "GET", route(job), undefined, auth(job));
        if (result.body.state !== "converting") return result.body;
        await delay(25);
    }
    throw new Error("conversion did not finish");
}

test("encoder helpers parse listings and produce safe arguments", async () => {
    process.env.CLOUDGRAM_HELPER_NO_START = "1";
    const { parseH264Encoders, convertEncodeArgs } = await import(
        "../../public/helper/cloudgram-helper.mjs"
    );
    const listing = [
        " V..... h264_qsv Intel",
        " V....D h264_nvenc NVIDIA",
        " V..... h264_amf AMD",
    ].join("\n");
    assert.deepEqual(parseH264Encoders(listing), [
        "h264_nvenc",
        "h264_amf",
        "h264_qsv",
    ]);
    assert.deepEqual(
        parseH264Encoders("noise h264_nvenc\n A..... h264_amf"),
        [],
    );
    assert.deepEqual(parseH264Encoders(" V..... h264_qsv Intel"), ["h264_qsv"]);
    for (const encoder of ["libx264", "h264_nvenc", "h264_amf", "h264_qsv"]) {
        const args = convertEncodeArgs(encoder);
        assert.deepEqual(args.slice(0, 2), ["-c:v", encoder]);
        assert.ok(args.every((arg) => !/[;&|`$<>]/.test(arg)));
    }
});

for (const encoder of ["h264_bogus", "invalid;name"]) {
    test(
        `encoder override ${encoder} falls back to CPU`,
        { skip: !available },
        async (t) => {
            const s = await start(t, { CLOUDGRAM_CONVERT_ENCODER: encoder });
            const data = source(s);
            const job = (await create(s, data.length)).body;
            await upload(s, job, data);
            await call(s, "POST", route(job, "/run"), undefined, auth(job));
            const status = await poll(s, job);
            assert.equal(status.state, "ready", JSON.stringify(status));
            assert.equal(status.encoder, "libx264");
        },
    );
}

test(
    "NVENC converts a real job when usable",
    { skip: !available },
    async (t) => {
        process.env.CLOUDGRAM_HELPER_NO_START = "1";
        const { parseH264Encoders, convertEncodeArgs } = await import(
            "../../public/helper/cloudgram-helper.mjs"
        );
        const listing = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], {
            encoding: "utf8",
        });
        const probe = spawnSync(
            "ffmpeg",
            [
                "-hide_banner",
                "-nostdin",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=0.3:size=640x360:rate=10",
                "-vf",
                "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                ...convertEncodeArgs("h264_nvenc"),
                "-f",
                "null",
                "-",
            ],
            { stdio: "ignore", timeout: 20000 },
        );
        if (
            !parseH264Encoders(listing.stdout || "").includes("h264_nvenc") ||
            probe.status !== 0
        ) {
            t.skip("NVENC is not listed or its real probe encode failed");
            return;
        }
        const s = await start(t, { CLOUDGRAM_CONVERT_ENCODER: "h264_nvenc" });
        const data = source(s);
        const job = (await create(s, data.length)).body;
        await upload(s, job, data);
        await call(s, "POST", route(job, "/run"), undefined, auth(job));
        const status = await poll(s, job);
        assert.equal(status.state, "ready", JSON.stringify(status));
        assert.equal(status.encoder, "h264_nvenc");
        const output = path.join(
            s.dir,
            "cloudgram-helper",
            `convert-${job.jobId}`,
            "out.mp4",
        );
        const result = spawnSync(
            "ffprobe",
            [
                "-v",
                "error",
                "-show_entries",
                "stream=codec_name",
                "-of",
                "json",
                output,
            ],
            { encoding: "utf8" },
        );
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(
            JSON.parse(result.stdout).streams.map(
                (stream) => stream.codec_name,
            ),
            ["h264", "aac"],
        );
    },
);

test(
    "validation, upload resync, conversion and cancellation",
    { skip: !available },
    async (t) => {
        const s = await start(t, {
            CLOUDGRAM_CONVERT_MAX_SOURCE_BYTES: "10000000",
        });
        assert.equal((await call(s, "GET", "/status")).body.convert, true);
        assert.equal(
            (
                await call(s, "GET", "/status", undefined, {
                    Origin: "https://evil.example",
                })
            ).status,
            403,
        );
        assert.equal(
            (await create(s, 1, "exe")).body.error.code,
            "unsupported_ext",
        );
        assert.equal((await create(s, 10000001)).body.error.code, "too_large");
        const data = source(s);
        const job = (await create(s, data.length)).body;
        assert.equal(
            (await create(s, data.length)).body.error.code,
            "helper_busy",
        );
        assert.equal(
            (
                await call(s, "GET", route(job), undefined, {
                    "X-Job-Token": "wrong",
                })
            ).status,
            403,
        );
        const resync = await call(
            s,
            "PUT",
            route(job, "/source?offset=1"),
            data.subarray(0, 1),
            auth(job),
        );
        assert.equal(resync.status, 409);
        assert.equal(resync.body.received, 0);
        assert.equal(
            (await call(s, "POST", route(job, "/run"), undefined, auth(job)))
                .status,
            409,
        );
        assert.equal(
            (
                await call(
                    s,
                    "PUT",
                    route(job, "/source?offset=0"),
                    Buffer.alloc(data.length + 1),
                    auth(job),
                )
            ).status,
            413,
        );
        await upload(s, job, data);
        assert.equal(
            (await call(s, "POST", route(job, "/run"), undefined, auth(job)))
                .status,
            202,
        );
        const status = await poll(s, job);
        assert.equal(status.state, "ready", JSON.stringify(status));
        assert.equal(status.encoder, "libx264");
        assert.match(
            status.playUrl,
            /^\/convert\/play\/[a-f0-9]+\/video\.mp4$/,
        );
        assert.ok(!status.playUrl.includes(job.token));
        const playToken = status.playUrl.split("/")[3];
        assert.equal(
            (await playRequest(s, status.playUrl.replace(playToken, job.token)))
                .status,
            404,
        );
        assert.equal(
            (await playRequest(s, status.playUrl.replace(playToken, "unknown")))
                .status,
            404,
        );
        assert.equal(
            (
                await playRequest(s, route(job), {
                    headers: { Origin: "http://localhost:5173" },
                })
            ).status,
            403,
        );
        assert.equal(
            (
                await call(s, "GET", route(job), undefined, {
                    "X-Job-Token": playToken,
                })
            ).status,
            403,
        );
        assert.equal(
            (
                await call(s, "DELETE", route(job), undefined, {
                    "X-Job-Token": playToken,
                })
            ).status,
            403,
        );
        assert.equal(
            (
                await playRequest(s, status.playUrl, {
                    headers: { Host: "evil.example" },
                })
            ).status,
            403,
        );
        assert.equal(
            (await call(s, "GET", status.playUrl + "/extra")).status,
            404,
        );
        assert.equal(
            (
                await call(
                    s,
                    "GET",
                    status.playUrl.replace("video.mp4", "other.mp4"),
                )
            ).status,
            404,
        );
        const output = path.join(
            s.dir,
            "cloudgram-helper",
            `convert-${job.jobId}`,
            "out.mp4",
        );
        const probe = spawnSync(
            "ffprobe",
            [
                "-v",
                "error",
                "-show_entries",
                "stream=codec_name",
                "-of",
                "json",
                output,
            ],
            { encoding: "utf8" },
        );
        const bytes = fs.readFileSync(output);
        const full = await playRequest(s, status.playUrl);
        assert.equal(full.status, 200);
        assert.equal(Number(full.headers["content-length"]), bytes.length);
        assert.equal(full.headers["content-type"], "video/mp4");
        assert.equal(full.headers["accept-ranges"], "bytes");
        assert.equal(full.headers["cache-control"], "no-store");
        assert.deepEqual(full.body, bytes);
        for (const [range, start, end] of [
            ["bytes=2-10", 2, 10],
            ["bytes=10-", 10, bytes.length - 1],
            ["bytes=-7", bytes.length - 7, bytes.length - 1],
        ]) {
            const result = await playRequest(s, status.playUrl, {
                headers: { Range: range, Origin: "http://localhost:5173" },
            });
            assert.equal(result.status, 206);
            assert.equal(
                result.headers["access-control-allow-origin"],
                "http://localhost:5173",
            );
            assert.equal(
                result.headers["content-range"],
                `bytes ${start}-${end}/${bytes.length}`,
            );
            assert.equal(
                Number(result.headers["content-length"]),
                end - start + 1,
            );
            assert.deepEqual(result.body, bytes.subarray(start, end + 1));
        }
        for (const range of [
            `bytes=${bytes.length}-`,
            "bytes=0-1,3-4",
            "bytes=-0",
        ]) {
            const result = await playRequest(s, status.playUrl, {
                headers: { Range: range },
            });
            assert.equal(result.status, 416);
            assert.equal(
                result.headers["content-range"],
                `bytes */${bytes.length}`,
            );
        }
        const head = await playRequest(s, status.playUrl, { method: "HEAD" });
        assert.equal(head.status, 200);
        assert.equal(Number(head.headers["content-length"]), bytes.length);
        assert.equal(head.body.length, 0);
        fs.rmSync(output);
        const missing = await playRequest(s, status.playUrl);
        assert.equal(missing.status, 404);
        assert.deepEqual(JSON.parse(missing.body), {
            error: { code: "not_found" },
        });
        assert.ok(!missing.body.toString().includes(s.dir));
        assert.ok(!missing.body.toString().includes("ENOENT"));
        assert.equal(probe.status, 0, probe.stderr);
        assert.deepEqual(
            JSON.parse(probe.stdout).streams.map((stream) => stream.codec_name),
            ["h264", "aac"],
        );
        assert.equal(
            (await call(s, "DELETE", route(job), undefined, auth(job))).status,
            204,
        );
        assert.equal(fs.existsSync(path.dirname(output)), false);
        assert.equal((await playRequest(s, status.playUrl)).status, 404);
    },
);

test(
    "active playback prevents idle exit and is revoked on delete",
    { skip: !available },
    async (t) => {
        const s = await start(t, { CLOUDGRAM_HELPER_IDLE_MS: "1500" });
        const data = source(s);
        const job = (await create(s, data.length)).body;
        await upload(s, job, data);
        await call(s, "POST", route(job, "/run"), undefined, auth(job));
        const status = await poll(s, job);
        assert.equal(status.state, "ready");
        const output = path.join(
            s.dir,
            "cloudgram-helper",
            `convert-${job.jobId}`,
            "out.mp4",
        );
        fs.truncateSync(output, 128 * 1024 * 1024);
        const response = await new Promise((resolve, reject) => {
            const req = http.get(
                { host: "127.0.0.1", port: s.port, path: status.playUrl },
                resolve,
            );
            req.on("error", reject);
        });
        response.pause();
        const closed = new Promise((resolve) =>
            response.once("close", resolve),
        );
        await delay(2000);
        assert.equal(s.child.exitCode, null);
        assert.equal(
            (await call(s, "DELETE", route(job), undefined, auth(job))).status,
            204,
        );
        response.resume();
        await closed;
        assert.equal(response.complete, false);
        assert.equal((await playRequest(s, status.playUrl)).status, 404);
    },
);

test(
    "play token cannot access an uploading job",
    { skip: !available },
    async (t) => {
        const preload = `import crypto from "node:crypto";
let next = 1;
const original = crypto.randomBytes;
crypto.randomBytes = function(size, ...args) {
    return size === 32 && !args.length ? Buffer.alloc(size, next++) : original.call(this, size, ...args);
};`;
        const s = await start(t, {
            NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(
                preload,
            )}`,
        });
        const job = (await create(s, 1)).body;
        const next = (parseInt(job.token.slice(0, 2), 16) + 1) & 255;
        const token = Buffer.alloc(32, next).toString("hex");
        assert.equal(
            (await playRequest(s, `/convert/play/${token}/video.mp4`)).status,
            404,
        );
        assert.equal(
            (await call(s, "DELETE", route(job), undefined, auth(job))).status,
            204,
        );
    },
);

test("disk reservation is enforced", { skip: !available }, async (t) => {
    const s = await start(t, {
        CLOUDGRAM_CONVERT_MIN_FREE_BYTES: String(Number.MAX_SAFE_INTEGER),
    });
    assert.equal((await create(s, 1)).body.error.code, "disk_full");
});

test("timeout removes failed files", { skip: !available }, async (t) => {
    const s = await start(t, { CLOUDGRAM_CONVERT_TIMEOUT_MS: "1" });
    const data = source(s);
    const job = (await create(s, data.length)).body;
    await upload(s, job, data);
    await call(s, "POST", route(job, "/run"), undefined, auth(job));
    const status = await poll(s, job);
    assert.equal(status.state, "failed");
    assert.equal(status.error.code, "timeout");
    assert.equal(
        fs.existsSync(
            path.join(s.dir, "cloudgram-helper", `convert-${job.jobId}`),
        ),
        false,
    );
});

test(
    "delete while converting removes files",
    { skip: !available },
    async (t) => {
        const s = await start(t);
        const data = source(s);
        const job = (await create(s, data.length)).body;
        await upload(s, job, data);
        await call(s, "POST", route(job, "/run"), undefined, auth(job));
        assert.equal(
            (await call(s, "DELETE", route(job), undefined, auth(job))).status,
            204,
        );
        assert.equal(
            fs.existsSync(
                path.join(s.dir, "cloudgram-helper", `convert-${job.jobId}`),
            ),
            false,
        );
    },
);

test(
    "upload and ready jobs keep the helper alive temporarily",
    { skip: !available },
    async (t) => {
        const s = await start(t, {
            CLOUDGRAM_HELPER_IDLE_MS: "250",
            CLOUDGRAM_CONVERT_READY_KEEP_MS: "700",
        });
        const data = source(s);
        const job = (await create(s, data.length)).body;
        await delay(600);
        assert.equal(s.child.exitCode, null);
        await upload(s, job, data);
        await call(s, "POST", route(job, "/run"), undefined, auth(job));
        assert.equal((await poll(s, job)).state, "ready");
        await delay(400);
        assert.equal(s.child.exitCode, null);
        await Promise.race([
            new Promise((resolve) => s.child.once("exit", resolve)),
            delay(3000).then(() => {
                throw new Error("helper did not exit");
            }),
        ]);
        assert.equal(s.child.exitCode, 0);
    },
);

test(
    "convert expiry uses last access and upload disk errors are sanitized",
    { skip: !available },
    async (t) => {
        process.env.CLOUDGRAM_HELPER_NO_START = "1";
        const { startHelper } = await import(
            "../../public/helper/cloudgram-helper.mjs"
        );
        let now = Date.now();
        let failWrite = true;
        const server = await startHelper({
            port: 0,
            deps: {
                now: () => now,
                open: async (...args) => {
                    const file = await fs.promises.open(...args);
                    if (failWrite) {
                        file.write = async () => {
                            const error = new Error("private ENOSPC path");
                            error.code = "ENOSPC";
                            throw error;
                        };
                    }
                    return file;
                },
            },
        });
        t.after(() => new Promise((resolve) => server.close(resolve)));
        const s = { port: server.address().port };
        const job = (await create(s, 4)).body;
        const full = await call(
            s,
            "PUT",
            route(job, "/source?offset=0"),
            Buffer.from("test"),
            auth(job),
        );
        assert.equal(full.status, 413);
        assert.deepEqual(full.body, { error: { code: "disk_full" } });
        failWrite = false;
        assert.equal(
            (
                await call(
                    s,
                    "PUT",
                    route(job, "/source?offset=0"),
                    Buffer.from("test"),
                    auth(job),
                )
            ).body.received,
            4,
        );
        now += 5 * 3600 * 1000;
        await call(s, "GET", route(job), undefined, auth(job));
        now += 2 * 3600 * 1000;
        server.sweepExtractJobs();
        assert.equal(
            (await call(s, "GET", route(job), undefined, auth(job))).status,
            200,
        );
        now += 6 * 3600 * 1000;
        server.sweepExtractJobs();
        assert.equal(
            (await call(s, "GET", route(job), undefined, auth(job))).status,
            404,
        );
    },
);

test("conversion keeps idle helper alive", { skip: !available }, async (t) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "convert-idle-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));
    const file = path.join(fixtureDir, "long.mpg");
    const generated = spawnSync(
        "ffmpeg",
        [
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=120:size=640x480:rate=15",
            "-c:v",
            "mpeg2video",
            "-threads",
            "1",
            file,
        ],
        { encoding: "utf8" },
    );
    assert.equal(generated.status, 0, generated.stderr);
    const data = fs.readFileSync(file);
    const s = await start(t, { CLOUDGRAM_HELPER_IDLE_MS: "300" });
    const job = (await create(s, data.length)).body;
    await upload(s, job, data);
    await call(s, "POST", route(job, "/run"), undefined, auth(job));
    await delay(450);
    assert.equal(s.child.exitCode, null);
    assert.equal(
        (await call(s, "GET", route(job), undefined, auth(job))).body.state,
        "converting",
    );
    await call(s, "DELETE", route(job), undefined, auth(job));
});
