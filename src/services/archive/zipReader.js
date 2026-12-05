import { limitsFor, zipError } from "./zipCore.js";

export function createZipReader(
    blob,
    {
        limits: options,
        workerFactory = () =>
            new Worker(new URL("../../workers/zipWorker.js", import.meta.url), {
                type: "module",
            }),
    } = {},
) {
    const limits = limitsFor(options);
    let worker;
    let active;
    let closed = false;
    let nextRequestId = 0;

    function close(error = zipError("zip_closed", "ZIP reader is closed")) {
        if (closed) return;
        closed = true;
        blob = null;
        if (worker) {
            worker.onmessage = null;
            worker.onerror = null;
            worker.onmessageerror = null;
            worker.terminate();
            worker = null;
        }
        active?.fail(error);
    }

    function start(operation, { id, password, signal } = {}) {
        const unavailable = closed
            ? zipError("zip_closed", "ZIP reader is closed")
            : active
            ? zipError("zip_busy", "ZIP reader is busy")
            : null;
        if (unavailable)
            return operation === "list"
                ? Promise.reject(unavailable)
                : new ReadableStream({
                      start(controller) {
                          controller.error(unavailable);
                      },
                  });

        const requestId = ++nextRequestId;
        let timer;
        let finished = false;
        let fail;
        const cleanup = () => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            active = null;
        };
        const abort = () =>
            close(zipError("zip_cancelled", "ZIP operation cancelled"));
        const send = () => {
            active = { fail };
            if (signal?.aborted) return abort();
            signal?.addEventListener("abort", abort, { once: true });
            timer = setTimeout(
                () =>
                    close(
                        zipError(
                            "zip_deadline",
                            "ZIP operation deadline exceeded",
                        ),
                    ),
                limits.deadlineMs,
            );
            try {
                const first = !worker;
                if (first) {
                    worker = workerFactory();
                    worker.onerror = () =>
                        close(zipError("zip_worker", "ZIP worker failed"));
                    worker.onmessageerror = () =>
                        close(
                            zipError("zip_worker", "ZIP worker message failed"),
                        );
                }
                worker.onmessage = ({ data }) => {
                    if (finished || data.requestId !== requestId) return;
                    if (data.type === "error")
                        close(zipError(data.code, data.message));
                    else receive(data);
                };
                worker.postMessage({
                    type: "start",
                    requestId,
                    operation,
                    ...(first ? { blob, limits } : {}),
                    id,
                    password,
                });
            } catch {
                close(zipError("zip_worker", "ZIP worker failed"));
            }
        };
        let receive;
        if (operation === "list")
            return new Promise((resolve, reject) => {
                fail = (error) => {
                    cleanup();
                    reject(error);
                };
                receive = (data) => {
                    if (data.type === "entries") {
                        cleanup();
                        resolve(data.entries);
                    }
                };
                send();
            });
        let ready = false;
        let demand = false;
        const pull = () => {
            ready = false;
            demand = false;
            try {
                worker.postMessage({ type: "pull", requestId });
            } catch {
                close(zipError("zip_worker", "ZIP worker failed"));
            }
        };
        return new ReadableStream(
            {
                start(controller) {
                    fail = (error) => {
                        if (!finished) {
                            cleanup();
                            controller.error(error);
                        }
                    };
                    receive = (data) => {
                        if (data.type === "ready") {
                            ready = true;
                            if (demand) pull();
                        } else if (data.type === "chunk")
                            controller.enqueue(data.chunk);
                        else if (data.type === "done") {
                            cleanup();
                            controller.close();
                        }
                    };
                    send();
                },
                pull() {
                    if (ready) pull();
                    else demand = true;
                },
                cancel() {
                    cleanup();
                    close(zipError("zip_cancelled", "ZIP operation cancelled"));
                },
            },
            { highWaterMark: 0 },
        );
    }
    return {
        list: (options) => start("list", options),
        extract: (id, options) => start("extract", { ...options, id }),
        close,
    };
}
