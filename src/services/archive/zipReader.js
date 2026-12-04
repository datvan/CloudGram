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
    function start(operation, { id, password, signal } = {}) {
        const worker = workerFactory();
        let finished = false;
        let fail;
        const cleanup = () => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            worker.terminate();
        };
        const abort = () =>
            fail(zipError("zip_cancelled", "ZIP operation cancelled"));
        const timer = setTimeout(
            () =>
                fail(
                    zipError("zip_deadline", "ZIP operation deadline exceeded"),
                ),
            limits.deadlineMs,
        );
        worker.onerror = () =>
            fail(zipError("zip_worker", "ZIP worker failed"));
        signal?.addEventListener("abort", abort, { once: true });
        const send = () => {
            if (signal?.aborted) abort();
            else
                worker.postMessage({
                    type: "start",
                    operation,
                    blob,
                    limits,
                    id,
                    password,
                });
        };
        if (operation === "list")
            return new Promise((resolve, reject) => {
                fail = (error) => {
                    cleanup();
                    reject(error);
                };
                worker.onmessage = ({ data }) => {
                    if (data.type === "entries") {
                        cleanup();
                        resolve(data.entries);
                    } else if (data.type === "error")
                        fail(zipError(data.code, data.message));
                };
                send();
            });
        let ready = false;
        let demand = false;
        return new ReadableStream(
            {
                start(controller) {
                    fail = (error) => {
                        if (!finished) {
                            cleanup();
                            controller.error(error);
                        }
                    };
                    worker.onmessage = ({ data }) => {
                        if (data.type === "ready") {
                            ready = true;
                            if (demand) {
                                demand = false;
                                ready = false;
                                worker.postMessage({ type: "pull" });
                            }
                        } else if (data.type === "chunk")
                            controller.enqueue(data.chunk);
                        else if (data.type === "done") {
                            cleanup();
                            controller.close();
                        } else if (data.type === "error")
                            fail(zipError(data.code, data.message));
                    };
                    send();
                },
                pull() {
                    if (ready) {
                        ready = false;
                        worker.postMessage({ type: "pull" });
                    } else demand = true;
                },
                cancel() {
                    cleanup();
                },
            },
            { highWaterMark: 0 },
        );
    }
    return {
        list: (options) => start("list", options),
        extract: (id, options) => start("extract", { ...options, id }),
    };
}
