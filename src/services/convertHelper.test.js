import test from "node:test";
import assert from "node:assert/strict";
import { convertWithHelper } from "./convertHelper.js";
import { HELPER_URL } from "./extractHelper.js";

const response = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
});

function fixture(options = {}) {
    const calls = [];
    const reads = [];
    const progress = [];
    let received = 0;
    let polls = 0;
    let active = false;
    const fetch = async (url, init) => {
        calls.push({ url, ...init });
        assert.equal(init.headers["X-CloudGram"], "1");
        if (init.method === "DELETE") return response({});
        if (url.endsWith("/convert/jobs")) {
            if (options.startError)
                return response({ error: { code: options.startError } }, 503);
            return response({
                jobId: "id",
                token: "secret-token",
                chunkSize: 2,
            });
        }
        assert.equal(init.headers["X-Job-Token"], "secret-token");
        if (init.method === "PUT") {
            const offset = Number(new URL(url).searchParams.get("offset"));
            if (options.upload) {
                const result = await options.upload(offset, calls);
                if (result) return result;
            }
            received = offset + init.body.byteLength;
            return response({ received });
        }
        if (url.endsWith("/run")) {
            if (options.runError)
                return response({ error: { code: options.runError } }, 400);
            return response({});
        }
        if (options.poll) return options.poll(++polls);
        return response(
            ++polls === 1
                ? { state: "converting", progress: { percent: 42 } }
                : {
                      state: "ready",
                      playUrl: "/convert/play/play-token/video.mp4",
                  },
        );
    };
    const read = async (start, end) => {
        assert.equal(active, false);
        active = true;
        reads.push([start, end]);
        await Promise.resolve();
        active = false;
        return new Uint8Array(end - start);
    };
    const setTimeout = (fn, ms) =>
        globalThis.setTimeout(fn, ms === 6000 ? ms : 0);
    const args = {
        read,
        size: 5,
        name: "private-name.mkv",
        ext: "mkv",
        fetch,
        setTimeout,
        onProgress: (event) => progress.push(event),
    };
    return { args, calls, reads, progress };
}

const deleted = (calls) => calls.some((call) => call.method === "DELETE");

test("uploads chunks, reports progress and closes the playable job", async () => {
    const f = fixture();
    const result = await convertWithHelper(f.args);
    assert.deepEqual(f.reads, [
        [0, 2],
        [2, 4],
        [4, 5],
    ]);
    assert.deepEqual(
        f.calls
            .filter((c) => c.method === "PUT")
            .map((c) => new URL(c.url).searchParams.get("offset")),
        ["0", "2", "4"],
    );
    assert.deepEqual(f.progress, [
        { stage: "uploading", percent: 40 },
        { stage: "uploading", percent: 80 },
        { stage: "uploading", percent: 100 },
        { stage: "converting", percent: 42 },
    ]);
    assert.equal(
        result.playUrl,
        `${HELPER_URL}/convert/play/play-token/video.mp4`,
    );
    await result.close();
    assert.ok(deleted(f.calls));
});

for (const encoder of ["h264_nvenc", undefined, "x y; rm", 123]) {
    test(`forwards only valid encoder strings: ${encoder}`, async () => {
        const f = fixture({
            poll: (count) =>
                response(
                    count === 1
                        ? {
                              state: "converting",
                              progress: { percent: 42 },
                              encoder,
                          }
                        : { state: "ready", playUrl: "/video.mp4" },
                ),
        });
        await convertWithHelper(f.args);
        assert.deepEqual(f.progress.at(-1), {
            stage: "converting",
            percent: 42,
            ...(encoder === "h264_nvenc" ? { encoder } : {}),
        });
    });
}

test("resynchronizes a conflicting upload offset", async () => {
    let conflict = true;
    const f = fixture({
        upload: () => {
            if (conflict) {
                conflict = false;
                return response({ received: 1 }, 409);
            }
        },
    });
    await convertWithHelper(f.args);
    assert.deepEqual(f.reads, [
        [0, 2],
        [1, 3],
        [3, 5],
    ]);
});

test("retries upload network errors", async () => {
    let failures = 0;
    const f = fixture({
        upload: () => {
            if (failures++ < 2) throw new TypeError("offline");
        },
    });
    await convertWithHelper(f.args);
    assert.equal(f.calls.filter((c) => c.method === "PUT").length, 5);
});

test("abort during job creation deletes the created job", async () => {
    const controller = new AbortController();
    const f = fixture();
    const fetch = f.args.fetch;
    let finishPost;
    let postStarted;
    const started = new Promise((resolve) => {
        postStarted = resolve;
    });
    f.args.fetch = async (url, init) => {
        if (init.method === "POST") {
            assert.equal(init.signal, undefined);
            postStarted();
            await new Promise((resolve) => {
                finishPost = resolve;
            });
        }
        return fetch(url, init);
    };
    f.args.signal = controller.signal;
    const conversion = convertWithHelper(f.args);
    await started;
    controller.abort();
    finishPost();
    await assert.rejects(conversion, { name: "AbortError", code: "aborted" });
    const cleanup = f.calls.find((call) => call.method === "DELETE");
    assert.equal(cleanup.url, `${HELPER_URL}/convert/jobs/id`);
    assert.equal(cleanup.headers["X-Job-Token"], "secret-token");
});

test("abort before job creation makes no request", async () => {
    const controller = new AbortController();
    const f = fixture();
    controller.abort();
    f.args.signal = controller.signal;
    await assert.rejects(convertWithHelper(f.args), {
        name: "AbortError",
        code: "aborted",
    });
    assert.deepEqual(f.calls, []);
});

for (const phase of ["upload", "convert"]) {
    test(`abort during ${phase} deletes the job`, async () => {
        const controller = new AbortController();
        const f = fixture(
            phase === "upload"
                ? {
                      upload: () => {
                          controller.abort();
                      },
                  }
                : {
                      poll: () => {
                          controller.abort();
                          return response({ state: "converting" });
                      },
                  },
        );
        f.args.signal = controller.signal;
        await assert.rejects(convertWithHelper(f.args), {
            name: "AbortError",
            code: "aborted",
        });
        assert.ok(deleted(f.calls));
    });
}

for (const [label, options, code, stage] of [
    ["busy", { startError: "helper_busy" }, "helper_busy", "start"],
    [
        "disk full",
        {
            upload: () =>
                response(
                    {
                        error: {
                            code: "disk_full",
                            message: "secret-token private-name.mkv",
                        },
                    },
                    400,
                ),
        },
        "disk_full",
        "upload",
    ],
    ["no ffmpeg", { runError: "no_ffmpeg" }, "no_ffmpeg", "convert"],
    [
        "failed",
        {
            poll: () =>
                response({
                    state: "failed",
                    error: {
                        code: "timeout",
                        message: "secret-token private-name.mkv",
                    },
                }),
        },
        "timeout",
        "convert",
    ],
    [
        "cancelled",
        { poll: () => response({ state: "cancelled" }) },
        "convert_failed",
        "convert",
    ],
]) {
    test(`maps ${label} without leaking private data`, async () => {
        const f = fixture(options);
        await assert.rejects(convertWithHelper(f.args), (error) => {
            assert.equal(error.code, code);
            assert.equal(error.stage, stage);
            assert.doesNotMatch(
                JSON.stringify(error) + error.message,
                /secret-token|private-name/,
            );
            return true;
        });
        assert.equal(deleted(f.calls), stage !== "start");
    });
}

test("maps an unreachable helper at start", async () => {
    const f = fixture();
    f.args.fetch = async () => {
        throw new TypeError("private-name secret-token");
    };
    await assert.rejects(convertWithHelper(f.args), {
        code: "helper_missing",
        stage: "start",
        message: "helper_missing",
    });
});

for (const source of ["injected", "global"]) {
    test(`uses ${source} timers without a receiver`, async (t) => {
        const realSet = globalThis.setTimeout;
        const realClear = globalThis.clearTimeout;
        function setTimeout(fn, ms) {
            if (this !== undefined && this !== globalThis)
                throw new TypeError("Illegal invocation");
            return realSet(fn, ms === 6000 ? ms : 0);
        }
        function clearTimeout(id) {
            if (this !== undefined && this !== globalThis)
                throw new TypeError("Illegal invocation");
            return realClear(id);
        }
        const f = fixture();
        if (source === "global") {
            t.mock.method(globalThis, "setTimeout", setTimeout);
            t.mock.method(globalThis, "clearTimeout", clearTimeout);
            delete f.args.setTimeout;
        } else {
            Object.assign(f.args, { setTimeout, clearTimeout });
        }
        const result = await convertWithHelper(f.args);
        await result.close();
        assert.ok(deleted(f.calls));
    });
}
