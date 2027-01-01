import { HELPER_URL } from "./extractHelper.js";
import { createOpfsSink } from "./opfsSink.js";

const CHUNK = 4 * 1024 * 1024;
const types = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
    webp: "image/webp", svg: "image/svg+xml", mp4: "video/mp4", webm: "video/webm",
    mov: "video/quicktime", mkv: "video/x-matroska", mp3: "audio/mpeg",
    wav: "audio/wav", pdf: "application/pdf", zip: "application/zip",
    txt: "text/plain", json: "application/json",
};
const failure = (code) => Object.assign(new Error(code), { code });
const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError", code: "aborted" });
const checkAbort = (signal) => { if (signal?.aborted) throw abortError(); };

function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(abortError());
        const done = () => { signal?.removeEventListener("abort", abort); resolve(); };
        const timer = setTimeout(done, ms);
        const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(abortError()); };
        signal?.addEventListener("abort", abort, { once: true });
    });
}

export async function cleanupUrlTemp() {
    try { await createOpfsSink({ dirName: "url-import-temp" }).cleanupStale(); } catch { /* Best effort. */ }
}

export async function probeUrlHelper(deps = {}, url) {
    let isGofile = false;
    try { isGofile = new URL(url).hostname === "gofile.io"; } catch { /* Other links retain the existing probe behavior. */ }
    const controller = new AbortController();
    let timer;
    try {
        const timeout = new Promise((resolve) => {
            timer = setTimeout(() => { controller.abort(); resolve("offline"); }, 2000);
        });
        const request = (async () => {
            try {
                const response = await (deps.fetch || globalThis.fetch)(`${HELPER_URL}/status`, {
                    headers: { "X-CloudGram": "1" }, signal: controller.signal,
                });
                if (!response.ok) return "outdated";
                const status = await response.json();
                return status.fetch === true && (!isGofile || (status.folders === true && Array.isArray(status.sites) && status.sites.includes("gofile"))) ? "ready" : "outdated";
            } catch { return "offline"; }
        })();
        return await Promise.race([request, timeout]);
    } finally { clearTimeout(timer); }
}

export async function listViaHelper({ url, signal }, deps = {}) {
    let response;
    try {
        response = await (deps.fetch || globalThis.fetch)(`${HELPER_URL}/list?url=${encodeURIComponent(url)}`, {
            headers: { "X-CloudGram": "1" }, signal,
        });
    } catch (error) {
        if (signal?.aborted || error?.name === "AbortError") throw error;
        throw failure("helper_missing");
    }
    let body;
    try { body = await response.json(); } catch { throw failure("upstream"); }
    if (!response.ok || body.error) throw failure(body.error?.code || "upstream");
    return { name: body.name, files: body.files };
}

export async function downloadViaHelper({ url, signal, onInfo, onProgress }, deps = {}) {
    const fetcher = deps.fetch || globalThis.fetch;
    const sink = deps.sink || createOpfsSink({ dirName: "url-import-temp" });
    const pause = deps.sleep || sleep;
    const now = deps.now || Date.now;
    let lastByteAt;
    let entry;
    let receivedResponse = false;
    let initialized = false;
    let total, name;
    let done = 0;
    let failures = 0;
    let lastError;
    const controller = new AbortController();
    const abortRequest = () => controller.abort();
    signal?.addEventListener("abort", abortRequest, { once: true });
    try {
        checkAbort(signal);
        await sink.cleanupStale();
        checkAbort(signal);
        for (;;) {
            const start = done;
            let response;
            try {
                const headers = { "X-CloudGram": "1" };
                if (initialized) headers.Range = `bytes=${done}-`;
                response = await fetcher(`${HELPER_URL}/fetch?url=${encodeURIComponent(url)}`, { headers, signal: controller.signal });
                receivedResponse = true;
            } catch (error) {
                checkAbort(signal);
                if (error?.name === "AbortError") throw abortError();
                if (!receivedResponse) throw failure("helper_missing");
                lastError = failure("upstream");
            }
            if (response) {
                checkAbort(signal);
                if (!initialized && response.ok && response.status !== 200) throw failure("upstream");
                if (!response.ok) {
                    let code;
                    try { code = (await response.json()).error?.code; } catch { /* Invalid helper response. */ }
                    checkAbort(signal);
                    lastError = failure(code || "upstream");
                    if (lastError.code !== "upstream") throw lastError;
                } else {
                    if (!initialized) {
                        const rawSize = response.headers.get("X-File-Size");
                        if (rawSize === null || !/^\d+$/.test(rawSize) || !Number.isSafeInteger(Number(rawSize))) throw failure("unknown_size");
                        total = Number(rawSize);
                        try { name = decodeURIComponent(response.headers.get("X-File-Name") || "download"); }
                        catch { name = "download"; }
                        onInfo?.({ name, size: total });
                        checkAbort(signal);
                        entry = await sink.open("download");
                        initialized = true;
                    } else {
                        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("Content-Range") || "");
                        if (response.status !== 206 || !range || Number(range[1]) !== done || Number(range[3]) !== total || Number(range[2]) >= total || Number(range[2]) < done || Number(response.headers.get("X-File-Size")) !== total) throw failure("size_changed");
                    }
                    const reader = response.body.getReader();
                    let buffer;
                    let buffered = 0;
                    const flush = async () => {
                        if (!buffered) return;
                        await entry.append(buffer.subarray(0, buffered));
                        done += buffered;
                        buffered = 0;
                        checkAbort(signal);
                        onProgress?.(done, total);
                        checkAbort(signal);
                    };
                    const cancel = () => { reader.cancel().catch(() => {}); };
                    signal?.addEventListener("abort", cancel, { once: true });
                    try {
                        for (;;) {
                            checkAbort(signal);
                            let result;
                            try { result = await reader.read(); }
                            catch (error) { checkAbort(signal); lastError = failure("upstream"); break; }
                            checkAbort(signal);
                            if (result.done) break;
                            const bytes = result.value;
                            if (bytes.byteLength) lastByteAt = now();
                            if (done + buffered + bytes.byteLength > total) throw failure("size_changed");
                            for (let offset = 0; offset < bytes.byteLength;) {
                                buffer ||= new Uint8Array(CHUNK);
                                const length = Math.min(CHUNK - buffered, bytes.byteLength - offset);
                                buffer.set(bytes.subarray(offset, offset + length), buffered);
                                buffered += length;
                                offset += length;
                                if (buffered === CHUNK) await flush();
                            }
                        }
                        await flush();
                    } finally {
                        signal?.removeEventListener("abort", cancel);
                        reader.releaseLock();
                    }
                    if (done === total) {
                        checkAbort(signal);
                        const result = await entry.finalize();
                        checkAbort(signal);
                        if (result.file.size !== total) throw failure("size_changed");
                        const ext = name.split(".").pop().toLowerCase();
                        const file = new File([result.file], name, { type: types[ext] || "application/octet-stream" });
                        return { file, dispose: () => entry.discard() };
                    }
                    lastError = failure("upstream");
                }
            }
            failures = done > start ? 0 : failures + 1;
            if (!done && failures >= 5) throw lastError;
            const remaining = done ? 30 * 60 * 1000 - (now() - lastByteAt) : Infinity;
            if (remaining <= 0) throw lastError;
            await pause(Math.min(remaining, 30000, 1000 * 2 ** Math.min(5, Math.max(0, failures - 1))), signal);
            checkAbort(signal);
            if (done && now() - lastByteAt >= 30 * 60 * 1000) throw lastError;
        }
    } catch (error) {
        controller.abort();
        if (entry) await entry.discard();
        if (signal?.aborted || error?.name === "AbortError") throw abortError();
        throw error;
    } finally {
        signal?.removeEventListener("abort", abortRequest);
    }
}
