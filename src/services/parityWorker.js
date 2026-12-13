import { RsError } from "../utils/rsCode.js";
import { handleParityRequest } from "./parityWorker.worker.js";

/**
 * Create a parity coder. Worker calls transfer input buffers by default: do not
 * reuse any input or other views of its buffer afterwards. Set copy: true to
 * structured-clone inputs instead. Inline calls do not transfer buffers.
 */
export function createParityCoder({ inline = false, copy = false } = {}) {
    const worker =
        !inline && typeof Worker !== "undefined"
            ? new Worker(new URL("./parityWorker.worker.js", import.meta.url), {
                  type: "module",
              })
            : null;
    const pending = new Map();
    let nextId = 0;
    let stopped = false;

    function stop(error) {
        if (stopped) return;
        stopped = true;
        worker?.terminate();
        for (const { reject } of pending.values()) reject(error);
        pending.clear();
    }

    function receive({ data }) {
        const job = pending.get(data.id);
        if (!job) return;
        pending.delete(data.id);
        if (data.error) {
            const error =
                data.error.code === "TOO_MANY_ERASURES"
                    ? new RsError(data.error.missing, data.error.m)
                    : Object.assign(new Error(data.error.message), {
                          name: data.error.name,
                      });
            job.reject(error);
        } else job.resolve(data.result);
    }

    if (worker) {
        worker.onmessage = receive;
        worker.onerror = (event) =>
            stop(new Error(event.message || "Parity worker failed"));
        worker.onmessageerror = () =>
            stop(new Error("Parity worker message error"));
    }

    function request(operation, args, inputs) {
        if (stopped)
            return Promise.reject(new Error("Parity coder terminated"));
        const id = nextId++;
        return new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject });
            const message = { id, operation, args };
            if (!worker) {
                queueMicrotask(() => {
                    if (!stopped)
                        receive({ data: handleParityRequest(message) });
                });
                return;
            }
            try {
                const buffers = copy
                    ? []
                    : [
                          ...new Set(
                              inputs.filter(Boolean).map((part) => part.buffer),
                          ),
                      ];
                worker.postMessage(message, buffers);
            } catch (error) {
                pending.delete(id);
                reject(error);
            }
        });
    }

    return {
        encode: (dataParts, m) =>
            request("encode", { dataParts, m }, dataParts),
        rebuild: (args) =>
            request("rebuild", args, [...args.parts, ...args.parity]),
        terminate: () => stop(new Error("Parity coder terminated")),
    };
}
