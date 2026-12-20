import { HELPER_URL, HelperError } from "./extractHelper.js";

function errorFor(code, stage) {
    const error = new HelperError(code);
    error.stage = stage;
    return error;
}

function abortable(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(new HelperError("aborted"));
    return new Promise((resolve, reject) => {
        const abort = () => reject(new HelperError("aborted"));
        signal.addEventListener("abort", abort, { once: true });
        promise
            .then(resolve, reject)
            .finally(() => signal.removeEventListener("abort", abort));
    });
}

export async function convertWithHelper({
    read,
    size,
    name,
    ext,
    onProgress,
    signal,
    fetch: fetchOverride,
    setTimeout: setOverride,
    clearTimeout: clearOverride,
}) {
    const fetchCall = fetchOverride ?? globalThis.fetch;
    const setTimer = setOverride ?? globalThis.setTimeout;
    const clearTimer = clearOverride ?? globalThis.clearTimeout;
    let stage = "start";
    let job;
    let closed = false;

    const pause = (ms) =>
        new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(new HelperError("aborted"));
            const cancel = () => {
                clearTimer(timer);
                signal.removeEventListener("abort", cancel);
                reject(new HelperError("aborted"));
            };
            const timer = setTimer(() => {
                signal?.removeEventListener("abort", cancel);
                resolve();
            }, ms);
            signal?.addEventListener("abort", cancel, { once: true });
        });
    const path = () => `/convert/jobs/${encodeURIComponent(job.jobId)}`;
    const close = async () => {
        if (!job || closed) return;
        closed = true;
        const controller = new AbortController();
        let timer;
        try {
            await Promise.race([
                Promise.resolve().then(() =>
                    fetchCall(`${HELPER_URL}${path()}`, {
                        method: "DELETE",
                        headers: {
                            "X-CloudGram": "1",
                            "X-Job-Token": job.token,
                        },
                        signal: controller.signal,
                    }),
                ),
                new Promise((resolve) => {
                    timer = setTimer(() => {
                        controller.abort();
                        resolve();
                    }, 6000);
                }),
            ]);
        } catch {
            // Cleanup is best effort.
        } finally {
            clearTimer(timer);
        }
    };
    const request = async (suffix, init = {}, cancellable = true) => {
        if (signal?.aborted) throw new HelperError("aborted");
        let response;
        try {
            response = await abortable(
                Promise.resolve().then(() =>
                    fetchCall(`${HELPER_URL}${suffix}`, {
                        ...init,
                        headers: {
                            "X-CloudGram": "1",
                            ...(job ? { "X-Job-Token": job.token } : {}),
                            ...init.headers,
                        },
                        ...(cancellable ? { signal } : {}),
                    }),
                ),
                cancellable ? signal : undefined,
            );
        } catch (error) {
            if (signal?.aborted || error?.name === "AbortError")
                throw new HelperError("aborted");
            throw errorFor("helper_missing", stage);
        }
        return response;
    };
    const data = async (response, cancellable = true) => {
        let body;
        try {
            body = await abortable(
                response.json(),
                cancellable ? signal : undefined,
            );
        } catch (error) {
            if (signal?.aborted || error?.name === "AbortError")
                throw new HelperError("aborted");
            throw errorFor("helper_missing", stage);
        }
        if (!response.ok)
            throw errorFor(body.error?.code || "convert_failed", stage);
        return body;
    };

    try {
        job = await data(
            await request(
                "/convert/jobs",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ name, size, ext }),
                },
                false,
            ),
            false,
        );
        if (signal?.aborted) throw new HelperError("aborted");
        stage = "upload";
        let offset = 0;
        let resyncs = 0;
        while (offset < size) {
            const chunk = await abortable(
                Promise.resolve().then(() =>
                    read(offset, Math.min(offset + job.chunkSize, size)),
                ),
                signal,
            );
            let response;
            for (let attempt = 0; ; attempt++) {
                try {
                    response = await request(
                        `${path()}/source?offset=${offset}`,
                        {
                            method: "PUT",
                            body: chunk,
                        },
                    );
                    if (response.status < 500 || attempt === 3) break;
                } catch (error) {
                    if (error.code !== "helper_missing" || attempt === 3)
                        throw error;
                }
                await pause([300, 900, 2700][attempt]);
            }
            if (response.status === 409) {
                const body = await abortable(response.json(), signal);
                if (
                    ++resyncs > 5 ||
                    !Number.isSafeInteger(body.received) ||
                    body.received < 0 ||
                    body.received > size
                )
                    throw errorFor(body.error?.code || "convert_failed", stage);
                offset = body.received;
            } else {
                const body = await data(response);
                if (
                    !Number.isSafeInteger(body.received) ||
                    body.received <= offset ||
                    body.received > size
                )
                    throw errorFor("convert_failed", stage);
                offset = body.received;
            }
            onProgress?.({
                stage: "uploading",
                percent: (offset / size) * 100,
            });
        }
        stage = "convert";
        await data(await request(`${path()}/run`, { method: "POST" }));
        let delay = 1000;
        for (;;) {
            const status = await data(await request(path(), { method: "GET" }));
            if (status.state === "ready")
                return { playUrl: HELPER_URL + status.playUrl, close };
            if (status.state === "failed" || status.state === "cancelled")
                throw errorFor(status.error?.code || "convert_failed", stage);
            if (status.progress?.percent != null)
                onProgress?.({
                    stage: "converting",
                    percent: Math.max(
                        0,
                        Math.min(100, status.progress.percent),
                    ),
                    ...(typeof status.encoder === "string" &&
                    /^[a-z0-9_]+$/.test(status.encoder)
                        ? { encoder: status.encoder }
                        : {}),
                });
            await pause(delay);
            delay = Math.min(delay * 2, 2000);
        }
    } catch (error) {
        await close();
        if (signal?.aborted || error?.name === "AbortError")
            throw new HelperError("aborted");
        throw error;
    }
}
