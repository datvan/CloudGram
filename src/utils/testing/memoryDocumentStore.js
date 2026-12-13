import { DocumentStoreError, PART } from "../../services/documentStore.js";
import { ALG, combineParts, hashPart } from "../sliceIntegrity.js";

export class CrashError extends Error {
    constructor() {
        super("Simulated crash");
        this.name = "CrashError";
    }
}

export function createMemoryDocumentStore() {
    const messages = new Map();
    const failures = new Map();
    const crashes = new Map();
    let nextId = 1;
    const calls = [];
    const deleted = [];
    function before(op, args) {
        calls.push({ op, args });
        const failure = failures.get(op);
        if (failure && failure.remaining-- === 0) {
            failures.delete(op);
            throw failure.error;
        }
    }
    function after(op) {
        const crash = crashes.get(op);
        if (crash && --crash.remaining === 0) {
            crashes.delete(op);
            throw new CrashError();
        }
    }
    function seed(bytes, { name = "", caption = "" } = {}) {
        const id = nextId++;
        messages.set(id, { id, name, caption, bytes: new Uint8Array(bytes) });
        return id;
    }
    const abort = (signal) => {
        if (signal?.aborted) throw new DocumentStoreError("ABORTED");
    };
    return {
        calls,
        deleted,
        seed,
        bytesOf: (id) => messages.get(id)?.bytes.slice(),
        corruptPart(id, index, fn) {
            const doc = messages.get(id);
            const start = index * PART;
            const part = doc.bytes.slice(start, start + PART);
            const result = fn(part);
            doc.bytes.set(result ?? part, start);
        },
        flipByte(id, offset) {
            messages.get(id).bytes[offset] ^= 1;
        },
        truncate(id, size) {
            const doc = messages.get(id);
            doc.bytes = doc.bytes.slice(0, size);
        },
        remove: (id) => messages.delete(id),
        failNext(op, error) {
            failures.set(op, { remaining: 0, error });
        },
        failAfter(op, n, error) {
            failures.set(op, { remaining: n, error });
        },
        crashAfter(op, n) {
            crashes.set(op, { remaining: n });
        },
        async uploadDocument({
            name,
            mime,
            caption,
            size,
            readPart,
            signal,
            onProgress,
        }) {
            before("uploadDocument", { name, mime, caption, size });
            abort(signal);
            const bytes = new Uint8Array(size);
            const hashes = [];
            for (
                let offset = 0, index = 0;
                offset < size;
                offset += PART, index++
            ) {
                abort(signal);
                const part = await readPart(index);
                abort(signal);
                if (
                    !(part instanceof Uint8Array) ||
                    part.length !== Math.min(PART, size - offset)
                )
                    throw new Error("Invalid part size");
                bytes.set(part, offset);
                hashes.push(await hashPart(part));
                onProgress?.(offset + part.length);
            }
            const partsHash = await combineParts(hashes);
            abort(signal);
            const id = seed(bytes, { name, caption });
            after("uploadDocument");
            return { id, size, partsHash, alg: ALG };
        },
        async getDocuments(ids) {
            before("getDocuments", { ids: [...ids] });
            const result = ids.map((id) => {
                const doc = messages.get(id);
                return doc
                    ? {
                          id,
                          size: doc.bytes.length,
                          name: doc.name,
                          caption: doc.caption,
                      }
                    : null;
            });
            after("getDocuments");
            return result;
        },
        async readPart(id, index, { signal } = {}) {
            before("readPart", { id, index });
            abort(signal);
            const doc = messages.get(id);
            if (!doc) throw new DocumentStoreError("MISSING");
            if (
                !Number.isInteger(index) ||
                index < 0 ||
                index * PART >= doc.bytes.length
            )
                throw new DocumentStoreError("RANGE");
            const result = doc.bytes.slice(index * PART, (index + 1) * PART);
            after("readPart");
            return result;
        },
        async deleteMessages(ids) {
            before("deleteMessages", { ids: [...ids] });
            for (const id of ids) {
                messages.delete(id);
                deleted.push(id);
            }
            after("deleteMessages");
        },
    };
}
