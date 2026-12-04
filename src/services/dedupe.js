import { hashBlob } from "./fileHash.js";

function checkAbort(signal) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

export function prepareDuplicateEntries(entries, results) {
    const checked = entries.map((entry, i) => ({
        ...entry,
        candidateOnly: true,
        ...(results[i].batchMatches.length && !results[i].matches.length
            ? { duplicateUpload: true }
            : {}),
    }));
    return {
        entries: checked,
        confirmed: results
            .map((result, i) => ({ ...result, entry: checked[i] }))
            .filter(
                (result) =>
                    result.status === "confirmed" && result.matches.length,
            ),
        batchOnly: results.filter(
            (result) => result.batchMatches.length && !result.matches.length,
        ).length,
    };
}

// matches contains confirmed library records, or unverified records for a candidate.
// onProgress receives (file, fraction); batchMatches contains previous source files.
export async function checkDuplicates(
    files,
    { index, hash = hashBlob, signal, onProgress },
) {
    const results = [];
    const batch = new Map();
    checkAbort(signal);
    for (const file of files) {
        checkAbort(signal);
        let sha256;
        try {
            sha256 = await hash(file, {
                signal,
                onProgress: (fraction) => onProgress?.(file, fraction),
            });
        } catch (error) {
            checkAbort(signal);
            throw error;
        }
        checkAbort(signal);
        const confirmed = index.lookupHash(file.size, sha256);
        const batchKey = `${file.size}:${sha256}`;
        const batchMatches = [...(batch.get(batchKey) ?? [])];
        const candidates = index
            .lookupSize(file.size)
            .filter(
                (record) =>
                    typeof record.sha256 !== "string" ||
                    !/^[0-9a-f]{64}$/.test(record.sha256) ||
                    record.hashedSize !== record.size,
            );
        const status =
            confirmed.length || batchMatches.length
                ? "confirmed"
                : candidates.length
                ? "candidate"
                : "unique";
        results.push({
            file,
            status,
            sha256,
            hashedSize: file.size,
            matches: status === "confirmed" ? confirmed : candidates,
            batchMatches,
        });
        if (!batch.has(batchKey)) batch.set(batchKey, []);
        batch.get(batchKey).push(file);
    }
    checkAbort(signal);
    return results;
}
