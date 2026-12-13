export const ALG = "sha256-parts-512k";

export function isEnabled() {
    return import.meta.env?.VITE_FEATURE_SLICE_INTEGRITY !== "0";
}

export async function hashPart(u8) {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", u8));
}

export async function combineParts(partHashes) {
    const bytes = new Uint8Array(partHashes.length * 32);
    partHashes.forEach((hash, index) => bytes.set(hash, index * 32));
    const digest = await hashPart(bytes);
    return Array.from(digest, (byte) =>
        byte.toString(16).padStart(2, "0"),
    ).join("");
}

export function compareSlices(recordSlices, observed) {
    const counts = new Map();
    const byIndex = new Map();
    for (const item of observed) {
        if (!item) continue;
        counts.set(item.index, (counts.get(item.index) ?? 0) + 1);
        byIndex.set(item.index, item);
    }
    const badSlices = [];
    for (
        let i = 0;
        i < Math.max(recordSlices.length, observed.length);
        i += 1
    ) {
        const record = recordSlices[i];
        const item = byIndex.get(i);
        if (
            !record ||
            !item ||
            counts.get(i) !== 1 ||
            record.size !== item.size ||
            (record.partsHash &&
                item.partsHash &&
                (!record.alg || record.alg === ALG) &&
                (!item.alg || item.alg === (record.alg || ALG)) &&
                record.partsHash !== item.partsHash)
        )
            badSlices.push(i + 1);
    }
    return {
        ok: badSlices.length === 0,
        badSlices,
        reason: badSlices.length ? `Slice ${badSlices[0]} mismatch` : "",
    };
}

export function summarize(recordSlices) {
    const count = recordSlices.filter(
        (slice) => slice?.partsHash && (!slice.alg || slice.alg === ALG),
    ).length;
    if (!count) return "unverified";
    return count === recordSlices.length ? "hashed" : "partial";
}
