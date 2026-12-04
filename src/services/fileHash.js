/** Hash a Blob in a worker. Progress ranges from 0 to 1. */
export function hashBlob(blob, { onProgress, signal } = {}) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
        }
        const worker = new Worker(
            new URL("../workers/hashWorker.js", import.meta.url),
            {
                type: "module",
            },
        );
        const finish = (callback, value) => {
            signal?.removeEventListener("abort", abort);
            worker.terminate();
            callback(value);
        };
        const abort = () =>
            finish(reject, new DOMException("Aborted", "AbortError"));
        signal?.addEventListener("abort", abort, { once: true });
        worker.onmessage = ({ data }) => {
            if (data.error !== undefined) finish(reject, new Error(data.error));
            else if (data.hash !== undefined) finish(resolve, data.hash);
            else if (data.progress !== undefined) {
                try {
                    onProgress?.(data.progress);
                } catch (error) {
                    finish(reject, error);
                }
            }
        };
        worker.onerror = (event) => finish(reject, new Error(event.message));
        worker.onmessageerror = () =>
            finish(reject, new Error("Worker message error"));
        try {
            worker.postMessage(blob);
        } catch (error) {
            finish(reject, error);
        }
    });
}
