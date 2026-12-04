import { hashBlobCore } from "./hashCore.js";

self.onmessage = async ({ data }) => {
    try {
        const hash = await hashBlobCore(data, (progress) =>
            self.postMessage({ progress }),
        );
        self.postMessage({ hash });
    } catch (error) {
        self.postMessage({ error: error.message });
    }
};
