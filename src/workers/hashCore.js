import { createSHA256 } from "hash-wasm";

const CHUNK_SIZE = 1024 * 1024;

export async function hashBlobCore(blob, onProgress) {
    const hash = await createSHA256();
    for (let offset = 0; offset < blob.size; offset += CHUNK_SIZE) {
        const end = Math.min(offset + CHUNK_SIZE, blob.size);
        hash.update(
            new Uint8Array(await blob.slice(offset, end).arrayBuffer()),
        );
        onProgress?.(end / blob.size);
    }
    if (blob.size === 0) onProgress?.(1);
    return hash.digest();
}
