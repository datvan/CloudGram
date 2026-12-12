import { encodeColumn, rebuildColumn, RsError } from "../utils/rsCode.js";

export function handleParityRequest({ id, operation, args }) {
    try {
        const result =
            operation === "encode"
                ? encodeColumn(args.dataParts, args.m)
                : rebuildColumn(args);
        return { id, result };
    } catch (error) {
        return {
            id,
            error: {
                message: error.message,
                name: error.name,
                ...(error instanceof RsError && {
                    code: error.code,
                    missing: error.missing,
                    m: error.m,
                }),
            },
        };
    }
}

if (
    globalThis.WorkerGlobalScope &&
    self instanceof globalThis.WorkerGlobalScope
) {
    self.onmessage = ({ data }) => {
        const response = handleParityRequest(data);
        const buffers = response.result
            ? [...new Set(response.result.map((part) => part.buffer))]
            : [];
        self.postMessage(response, buffers);
    };
}
