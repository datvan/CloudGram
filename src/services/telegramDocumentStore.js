import { Api } from "telegram";
import { pooledFilePart, uploadParts, turns } from "../utils/transfer.js";
import { ALG, hashPart, combineParts } from "../utils/sliceIntegrity.js";
import { DocumentStoreError, PART } from "./documentStore.js";

const sendTurns = turns(2);

export function createTelegramDocumentStore({ client, deps = {} }) {
    const cache = new Map();
    const read = deps.pooledFilePart ?? pooledFilePart;
    const upload = deps.uploadParts ?? uploadParts;
    const send =
        deps.sendFile ?? ((client, options) => client.sendFile("me", options));
    const hash = deps.hashPart ?? hashPart;
    const checkAbort = (signal) => {
        if (signal?.aborted) throw new DocumentStoreError("ABORTED");
    };
    const translate = (error, signal) => {
        checkAbort(signal);
        if (error instanceof DocumentStoreError) throw error;
        const result = new DocumentStoreError(
            typeof error?.seconds === "number" ? "FLOOD" : "NETWORK",
        );
        if (result.code === "FLOOD") result.seconds = error.seconds;
        result.cause = error;
        throw result;
    };
    async function fetchMessages(ids) {
        return client.getMessages("me", { ids });
    }
    return {
        async uploadDocument({
            name,
            mime,
            caption,
            size,
            readPart,
            signal,
            onProgress,
        }) {
            let sending = false;
            try {
                checkAbort(signal);
                if (size === 0)
                    throw new DocumentStoreError(
                        "RANGE",
                        "empty documents are not supported",
                    );
                if (!Number.isSafeInteger(size) || size < 0)
                    throw new DocumentStoreError("RANGE");
                const count = Math.ceil(size / PART);
                const hashes = new Array(count);
                const file = {
                    size,
                    name,
                    slice(start, end) {
                        if (
                            !Number.isSafeInteger(start) ||
                            start < 0 ||
                            start % PART ||
                            !Number.isSafeInteger(end) ||
                            end > size ||
                            end <= start
                        )
                            throw new DocumentStoreError("RANGE");
                        return {
                            async arrayBuffer() {
                                const result = new Uint8Array(end - start);
                                for (
                                    let index = start / PART;
                                    index < Math.ceil(end / PART);
                                    index++
                                ) {
                                    checkAbort(signal);
                                    const bytes = await readPart(index);
                                    checkAbort(signal);
                                    const expected = Math.min(
                                        PART,
                                        size - index * PART,
                                    );
                                    if (
                                        !(bytes instanceof Uint8Array) ||
                                        bytes.length !== expected
                                    )
                                        throw new DocumentStoreError("NETWORK");
                                    hashes[index] = await hash(bytes);
                                    const offset = index * PART - start;
                                    result.set(
                                        bytes.subarray(
                                            0,
                                            Math.min(
                                                bytes.length,
                                                result.length - offset,
                                            ),
                                        ),
                                        offset,
                                    );
                                }
                                return result.buffer;
                            },
                        };
                    },
                };
                const inputFile = await upload(client, file, {
                    signal,
                    onProgress,
                });
                checkAbort(signal);
                if (
                    Array.from({ length: count }, (_, i) => hashes[i]).some(
                        (h) => !h,
                    )
                )
                    throw new DocumentStoreError("NETWORK");
                const partsHash = await combineParts(hashes);
                if (
                    inputFile.partsHash !== undefined &&
                    inputFile.partsHash !== partsHash
                )
                    throw new DocumentStoreError(
                        "NETWORK",
                        "hash mismatch between upload and source",
                    );
                await sendTurns.take();
                let given = false;
                const give = () => {
                    if (!given) {
                        given = true;
                        sendTurns.give();
                    }
                };
                const stuck = setTimeout(give, 120000);
                let message;
                try {
                    checkAbort(signal);
                    sending = true;
                    message = await send(client, {
                        file: inputFile,
                        forceDocument: true,
                        caption,
                        mimeType: mime ?? "application/octet-stream",
                        attributes: [
                            new Api.DocumentAttributeFilename({
                                fileName: name,
                            }),
                        ],
                    });
                    sending = false;
                } finally {
                    clearTimeout(stuck);
                    give();
                }
                const doc = message?.media?.document;
                return {
                    id: message.id,
                    size: Number(doc?.size?.value ?? doc?.size),
                    partsHash,
                    alg: ALG,
                };
            } catch (error) {
                try {
                    translate(error, signal);
                } catch (mapped) {
                    if (sending) mapped.maybeSent = true;
                    throw mapped;
                }
            }
        },
        async getDocuments(ids) {
            try {
                const result = [];
                for (let start = 0; start < ids.length; start += 100) {
                    const batch = ids.slice(start, start + 100);
                    const messages = await fetchMessages(batch);
                    const found = new Map(
                        messages.filter(Boolean).map((m) => [m.id, m]),
                    );
                    result.push(
                        ...batch.map((id) => {
                            const message = found.get(id);
                            const doc = message?.media?.document;
                            return doc
                                ? {
                                      id,
                                      size: Number(doc.size?.value ?? doc.size),
                                      name: doc.attributes.find(
                                          (a) => a.fileName != null,
                                      )?.fileName,
                                      caption: message.message,
                                  }
                                : null;
                        }),
                    );
                }
                return result;
            } catch (error) {
                translate(error);
            }
        },
        async readPart(id, index, { signal, _refreshed = false } = {}) {
            try {
                checkAbort(signal);
                let target = cache.get(id);
                if (target) {
                    cache.delete(id);
                } else {
                    const messages = await fetchMessages([id]);
                    checkAbort(signal);
                    const doc = messages.find((message) => message?.id === id)
                        ?.media?.document;
                    if (!doc) throw new DocumentStoreError("MISSING");
                    target = {
                        location: new Api.InputDocumentFileLocation({
                            id: doc.id,
                            accessHash: doc.accessHash,
                            fileReference: doc.fileReference,
                            thumbSize: "",
                        }),
                        dcId: doc.dcId,
                        size: Number(doc.size?.value ?? doc.size),
                    };
                }
                cache.set(id, target);
                if (cache.size > 16) cache.delete(cache.keys().next().value);
                if (
                    !Number.isInteger(index) ||
                    index < 0 ||
                    (index * PART >= target.size &&
                        (target.size > 0 || index > 0))
                )
                    throw new DocumentStoreError("RANGE");
                if (target.size === 0) return new Uint8Array();
                let bytes;
                try {
                    bytes = await read(client, target, index, PART);
                } catch (error) {
                    if (
                        _refreshed ||
                        (!String(error?.message ?? "").includes(
                            "FILE_REFERENCE_EXPIRED",
                        ) &&
                            !String(error?.errorMessage ?? "").includes(
                                "FILE_REFERENCE_EXPIRED",
                            ))
                    )
                        throw error;
                    cache.delete(id);
                    checkAbort(signal);
                    return await this.readPart(id, index, {
                        signal,
                        _refreshed: true,
                    });
                }
                checkAbort(signal);
                if (bytes.length !== Math.min(PART, target.size - index * PART))
                    throw new DocumentStoreError("NETWORK");
                return bytes;
            } catch (error) {
                translate(error, signal);
            }
        },
        async deleteMessages(ids) {
            if (!ids.length) return;
            try {
                await client.deleteMessages("me", ids, { revoke: true });
                for (const id of ids) cache.delete(id);
            } catch (error) {
                translate(error);
            }
        },
    };
}
