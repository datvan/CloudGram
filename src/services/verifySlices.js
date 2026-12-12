import { SLICE_INTEGRITY } from "../config/features";
import { encryptedSize } from "./fileCrypto";

export async function quickVerify(client, fileEntry, { signal } = {}) {
    const result = (state, badSlices = [], reason) => ({
        state,
        badSlices,
        checkedAt: Date.now(),
        level: "quick",
        ...(reason ? { reason } : {}),
    });
    if (!SLICE_INTEGRITY) return result("unknown", [], "skipped");
    const parts = fileEntry?.parts;
    if (!parts || parts.length < 2) return result("unknown", [], "not split");
    try {
        const badSlices = [];
        for (let start = 0; start < parts.length; start += 100) {
            if (signal?.aborted) return result("unknown", [], "aborted");
            const batch = parts.slice(start, start + 100);
            const messages = await client.getMessages("me", {
                ids: batch.map((part) => part.id),
            });
            if (signal?.aborted) return result("unknown", [], "aborted");
            const found = new Map(
                messages.filter(Boolean).map((m) => [m.id, m]),
            );
            batch.forEach((part, index) => {
                const doc = found.get(part.id)?.media?.document;
                const size = Number(doc?.size?.value ?? doc?.size);
                if (
                    !doc ||
                    size !== (part.enc ? encryptedSize(part.size) : part.size)
                )
                    badSlices.push(start + index + 1);
            });
        }
        return result(badSlices.length ? "damaged" : "quick-ok", badSlices);
    } catch (error) {
        return result(
            "unknown",
            [],
            signal?.aborted
                ? "aborted"
                : (error?.message ?? "verification failed"),
        );
    }
}
