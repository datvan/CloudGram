import { Api } from "telegram";
import { downloadParts } from "../utils/transfer";
import * as sliceIntegrity from "../utils/sliceIntegrity";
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

export async function deepVerify(
    client,
    fileEntry,
    { signal, onProgress } = {},
) {
    const { ALG, hashPart, combineParts, compareSlices } = sliceIntegrity;
    const hashes = [];
    let backfill = false;
    const result = (state, badSlices = [], reason) => ({
        state,
        badSlices,
        checkedAt: Date.now(),
        level: "deep",
        hashes,
        backfill,
        ...(reason ? { reason } : {}),
    });
    if (!SLICE_INTEGRITY) return result("unknown", [], "skipped");
    const parts = Array.isArray(fileEntry?.parts)
        ? fileEntry.parts
        : fileEntry?.file_id != null && fileEntry?.size != null
          ? [{ ...fileEntry, id: fileEntry.file_id }]
          : [];
    if (!parts.length) return result("unknown", [], "no slices");
    hashes.length = parts.length;
    const stored = parts.map((part) => ({
        ...part,
        size: part.enc ? encryptedSize(part.size) : part.size,
    }));
    const total = stored.reduce((sum, part) => sum + part.size, 0);
    let done = 0;
    const observed = [];
    const checkAbort = () => {
        if (signal?.aborted) throw new Error("aborted");
    };
    try {
        for (const [index, part] of stored.entries()) {
            checkAbort();
            const messages = await client.getMessages("me", { ids: [part.id] });
            checkAbort();
            const doc = messages.find((message) => message?.id === part.id)
                ?.media?.document;
            const size = Number(doc?.size?.value ?? doc?.size);
            if (!doc || size !== part.size) {
                observed.push({ index, size: doc ? size : -1 });
                continue;
            }
            const partHashes = [];
            await downloadParts(
                client,
                {
                    location: new Api.InputDocumentFileLocation({
                        id: doc.id,
                        accessHash: doc.accessHash,
                        fileReference: doc.fileReference,
                        thumbSize: "",
                    }),
                    dcId: doc.dcId,
                    size,
                },
                {
                    partSize: 512 * 1024,
                    inflight: 1,
                    write: async (bytes, offset) => {
                        checkAbort();
                        for (let at = 0; at < bytes.length; at += 512 * 1024) {
                            partHashes[(offset + at) / (512 * 1024)] =
                                await hashPart(
                                    bytes.subarray(at, at + 512 * 1024),
                                );
                            checkAbort();
                        }
                        done += bytes.length;
                        onProgress?.(total ? done / total : 1, index + 1);
                        checkAbort();
                    },
                },
            );
            checkAbort();
            if (!size) partHashes.push(await hashPart(new Uint8Array()));
            const partsHash = await combineParts(partHashes);
            checkAbort();
            hashes[index] = { partsHash, alg: ALG };
            if (!part.partsHash) backfill = true;
            observed.push({ index, size, partsHash });
        }
        const comparison = compareSlices(stored, observed);
        if (!comparison.ok) return result("damaged", comparison.badSlices);
        if (
            stored.some(
                (part) => part.partsHash && part.alg && part.alg !== ALG,
            )
        )
            return result("unknown", [], "unsupported hash algorithm");
        return result("deep-ok", comparison.badSlices);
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
