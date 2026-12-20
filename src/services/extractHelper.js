export const HELPER_URL = "http://127.0.0.1:47633";

const unsafe = new Set([
    "unsafe_path",
    "link",
    "too_many_entries",
    "ratio",
    "too_deep",
    "duplicate_path",
    "stream",
    "verify",
]);
const known = new Set([
    "no_extractor",
    "helper_busy",
    "too_large",
    "needs_password",
    "wrong_password",
    "corrupt",
    "unsupported",
    "timeout",
    "aborted",
]);

export class HelperError extends Error {
    constructor(code, message = code, detail) {
        super(message);
        this.name = code === "aborted" ? "AbortError" : "HelperError";
        this.code = code;
        if (detail !== undefined) this.detail = detail;
    }
}

function failure(error = {}) {
    const detail = error.code;
    const code = unsafe.has(detail)
        ? "archive_unsafe"
        : known.has(detail)
        ? detail
        : "helper_failed";
    return new HelperError(code, error.message || code, detail);
}

function aborted() {
    return new HelperError("aborted");
}

function timers(deps) {
    const set = deps.setTimeout;
    const clear = deps.clearTimeout;
    return {
        set: set
            ? (fn, ms) => set(fn, ms)
            : (fn, ms) => globalThis.setTimeout(fn, ms),
        clear: clear ? (id) => clear(id) : (id) => globalThis.clearTimeout(id),
    };
}

function pause(ms, signal, deps) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(aborted());
        const t = timers(deps);
        const finish = () => {
            signal?.removeEventListener("abort", cancel);
            resolve();
        };
        const id = t.set(finish, ms);
        const cancel = () => {
            t.clear(id);
            signal?.removeEventListener("abort", cancel);
            reject(aborted());
        };
        signal?.addEventListener("abort", cancel, { once: true });
    });
}

async function request(path, init, deps, signal) {
    if (signal?.aborted) throw aborted();
    try {
        return await (deps.fetch || globalThis.fetch)(`${HELPER_URL}${path}`, {
            ...init,
            headers: { "X-CloudGram": "1", ...init.headers },
            signal,
        });
    } catch (error) {
        if (signal?.aborted || error.name === "AbortError") throw aborted();
        throw new HelperError("helper_missing", error.message);
    }
}

async function check(response) {
    if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw failure(data.error);
    }
    return response;
}

export async function probeExtractHelper({ fetch, signal, ...deps } = {}) {
    const controller = new AbortController();
    const t = timers(deps);
    const timer = t.set(() => controller.abort(), 2000);
    const cancel = () => controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) controller.abort();
    try {
        const response = await request(
            "/extract/capabilities",
            {},
            { ...deps, fetch },
            controller.signal,
        );
        if (response.status === 404) return { status: "outdated" };
        if (!response.ok) return { status: "unreachable" };
        const data = await response.json();
        const status =
            data.protocol !== 1
                ? "outdated"
                : !data.formats?.["7z"] && !data.formats?.rar
                ? "no_extractor"
                : "ready";
        return {
            status,
            formats: data.formats,
            limits: data.limits,
            busy: data.busy,
        };
    } catch {
        if (signal?.aborted) throw aborted();
        // A blocked cross-origin/private-network request looks like a network failure.
        return { status: "unreachable" };
    } finally {
        t.clear(timer);
        signal?.removeEventListener("abort", cancel);
    }
}

export async function createExtractJob(info, deps = {}) {
    const response = await check(
        await request(
            "/extract/jobs",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(info),
            },
            deps,
            deps.signal,
        ),
    );
    const data = await response.json();
    const job = new ExtractJob(data, deps);
    if (deps.signal?.aborted) {
        await job.close();
        throw aborted();
    }
    return job;
}

export class ExtractJob {
    constructor(data, deps = {}) {
        this.id = data.jobId;
        this.token = data.token;
        this.chunkSize = data.chunkSize;
        this.deps = deps;
        this.closed = false;
    }
    async call(suffix = "", init = {}, signal = this.deps.signal) {
        try {
            return await request(
                `/extract/jobs/${encodeURIComponent(this.id)}${suffix}`,
                {
                    ...init,
                    headers: { "X-Job-Token": this.token, ...init.headers },
                },
                this.deps,
                signal,
            );
        } catch (error) {
            if (error.code === "aborted") await this.close();
            throw error;
        }
    }
    async upload(blob, { onProgress, signal = this.deps.signal } = {}) {
        let offset = 0;
        let resyncs = 0;
        try {
            while (offset < blob.size) {
                let response;
                for (let attempt = 0; ; attempt++) {
                    try {
                        response = await this.call(
                            `/source?offset=${offset}`,
                            {
                                method: "PUT",
                                body: blob.slice(
                                    offset,
                                    Math.min(
                                        offset + this.chunkSize,
                                        blob.size,
                                    ),
                                ),
                            },
                            signal,
                        );
                        if (response.status < 500) break;
                        if (attempt === 3) {
                            await check(response);
                        }
                    } catch (error) {
                        if (error.code !== "helper_missing" || attempt === 3)
                            throw error;
                    }
                    await pause([300, 900, 2700][attempt], signal, this.deps);
                }
                if (response.status === 409) {
                    const data = await response.json();
                    if (
                        ++resyncs > 5 ||
                        !Number.isSafeInteger(data.received) ||
                        data.received < 0 ||
                        data.received > blob.size
                    )
                        throw failure(data.error);
                    offset = data.received;
                } else {
                    await check(response);
                    const data = await response.json();
                    if (
                        !Number.isSafeInteger(data.received) ||
                        data.received <= offset ||
                        data.received > blob.size
                    )
                        throw failure();
                    offset = data.received;
                }
                onProgress?.({ sent: offset, total: blob.size });
            }
        } catch (error) {
            if (error.code === "aborted") await this.close();
            throw error;
        }
    }
    async run(password, { signal = this.deps.signal } = {}) {
        await check(
            await this.call(
                "/run",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(
                        password === undefined ? {} : { password },
                    ),
                },
                signal,
            ),
        );
    }
    async waitReady({ onProgress, signal = this.deps.signal } = {}) {
        let delay = 500;
        try {
            for (;;) {
                const response = await check(await this.call("", {}, signal));
                const data = await response.json();
                if (data.state === "ready") return data.entries;
                if (data.state === "failed") throw failure(data.error);
                if (data.progress) onProgress?.(data.progress);
                await pause(delay, signal, this.deps);
                delay = Math.min(delay * 2, 2000);
            }
        } catch (error) {
            if (error.code === "aborted") await this.close();
            throw error;
        }
    }
    async openFile(entryId, { signal = this.deps.signal } = {}) {
        const response = await this.call(
            `/files/${encodeURIComponent(entryId)}`,
            {},
            signal,
        );
        if (response.status !== 200) {
            await check(response);
            throw failure();
        }
        return response.body;
    }
    async close() {
        if (this.closed) return;
        this.closed = true;
        const controller = new AbortController();
        const t = timers(this.deps);
        let timer;
        const deadline = new Promise((resolve) => {
            timer = t.set(() => {
                controller.abort();
                resolve();
            }, 6300);
        });
        const cleanup = async () => {
            for (const delay of [200, 400, 800, 1600, 3200, 0]) {
                try {
                    const response = await request(
                        `/extract/jobs/${encodeURIComponent(this.id)}`,
                        {
                            method: "DELETE",
                            headers: { "X-Job-Token": this.token },
                        },
                        this.deps,
                        controller.signal,
                    );
                    if (response.status !== 409) return;
                } catch {
                    if (controller.signal.aborted) return;
                }
                if (!delay) return;
                try {
                    await pause(delay, controller.signal, this.deps);
                } catch {
                    return;
                }
            }
        };
        // Cleanup is best effort; the helper TTL sweeps leftover jobs.
        try {
            await Promise.race([cleanup(), deadline]);
        } catch {
            /* Never fail extraction cleanup. */
        } finally {
            controller.abort();
            t.clear(timer);
        }
    }
}
