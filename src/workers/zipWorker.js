import { openZip, mapZipError } from "../services/archive/zipCore.js";

let release;
self.onmessage = async ({ data }) => {
    if (data.type === "pull") {
        if (release) {
            const resolve = release;
            release = null;
            resolve();
        }
        return;
    }
    if (data.type !== "start") return;
    let zip;
    try {
        zip = await openZip(data.blob, data.limits);
        if (data.operation === "list") {
            if (data.password) await zip.checkPassword(data.password);
            self.postMessage({ type: "entries", entries: zip.entries });
        } else {
            await zip.extract(
                data.id,
                async (chunk) => {
                    await new Promise((resolve) => {
                        release = resolve;
                        self.postMessage({ type: "ready" });
                    });
                    const output = chunk.slice();
                    self.postMessage({ type: "chunk", chunk: output }, [
                        output.buffer,
                    ]);
                },
                { password: data.password },
            );
            self.postMessage({ type: "done" });
        }
    } catch (error) {
        const mapped = mapZipError(error);
        self.postMessage({
            type: "error",
            code: mapped.code,
            message: mapped.message,
        });
    } finally {
        if (zip) await zip.close();
    }
};
