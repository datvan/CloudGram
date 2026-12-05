import { openZip, mapZipError } from "../services/archive/zipCore.js";

let zip;
let activeRequestId;
let release;
self.onmessage = async ({ data }) => {
    if (data.type === "pull") {
        if (release && data.requestId === activeRequestId) {
            const resolve = release;
            release = null;
            resolve();
        }
        return;
    }
    if (data.type !== "start") return;
    const { requestId } = data;
    if (activeRequestId !== undefined) {
        self.postMessage({
            type: "error",
            requestId,
            code: "zip_busy",
            message: "ZIP reader is busy",
        });
        return;
    }
    activeRequestId = requestId;
    let result;
    try {
        if (!zip) zip = await openZip(data.blob, data.limits);
        if (data.operation === "list") {
            if (data.password) await zip.checkPassword(data.password);
            result = { type: "entries", entries: zip.entries };
        } else {
            await zip.extract(
                data.id,
                async (chunk) => {
                    await new Promise((resolve) => {
                        release = resolve;
                        self.postMessage({ type: "ready", requestId });
                    });
                    const output = chunk.slice();
                    self.postMessage(
                        { type: "chunk", requestId, chunk: output },
                        [output.buffer],
                    );
                },
                { password: data.password },
            );
            result = { type: "done" };
        }
    } catch (error) {
        const mapped = mapZipError(error);
        result = {
            type: "error",
            code: mapped.code,
            message: mapped.message,
        };
    }
    release = null;
    activeRequestId = undefined;
    self.postMessage({ ...result, requestId });
};
