import test from "node:test";
import assert from "node:assert/strict";
import { ExtractJob, probeExtractHelper } from "./extractHelper.js";

for (const source of ["injected", "global"]) {
    for (const operation of ["probe", "pause", "close"]) {
        test(`${operation} accepts browser-like ${source} timers`, async (t) => {
            const realSet = globalThis.setTimeout;
            const realClear = globalThis.clearTimeout;
            function setTimeout(fn, ms) {
                if (this !== undefined && this !== globalThis)
                    throw new TypeError("Illegal invocation");
                return realSet(fn, ms === 500 ? 0 : ms);
            }
            function clearTimeout(id) {
                if (this !== undefined && this !== globalThis)
                    throw new TypeError("Illegal invocation");
                return realClear(id);
            }
            const deps = {};
            if (source === "global") {
                t.mock.method(globalThis, "setTimeout", setTimeout);
                t.mock.method(globalThis, "clearTimeout", clearTimeout);
            } else {
                Object.assign(deps, { setTimeout, clearTimeout });
            }
            const calls = [];
            let polls = 0;
            deps.fetch = async (url, init) => {
                calls.push({ url, method: init.method });
                if (url.endsWith("/extract/capabilities"))
                    return {
                        ok: true,
                        json: async () => ({
                            protocol: 1,
                            formats: { "7z": true },
                        }),
                    };
                if (init.method === "DELETE") return { status: 204 };
                return {
                    ok: true,
                    json: async () =>
                        ++polls === 1
                            ? { state: "extracting" }
                            : { state: "ready", entries: ["file"] },
                };
            };
            if (operation === "probe") {
                assert.equal((await probeExtractHelper(deps)).status, "ready");
                assert.match(calls[0].url, /\/extract\/capabilities$/);
            } else {
                const job = new ExtractJob(
                    { jobId: "id", token: "token" },
                    deps,
                );
                if (operation === "pause") {
                    assert.deepEqual(await job.waitReady(), ["file"]);
                    assert.equal(polls, 2);
                } else {
                    await job.close();
                    assert.match(calls[0].url, /\/extract\/jobs\/id$/);
                    assert.equal(calls[0].method, "DELETE");
                }
            }
        });
    }
}
