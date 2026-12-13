export const PART = 524288;

export class DocumentStoreError extends Error {
    constructor(code, message = code) {
        super(message);
        this.name = "DocumentStoreError";
        this.code = code;
    }
}

/**
 * @typedef {Object} DocumentStore
 * @property {(options: {name: string, mime: string, caption: string, size: number, readPart: (index: number) => Promise<Uint8Array>, signal?: AbortSignal, onProgress?: (bytes: number) => void}) => Promise<{id: number, size: number, partsHash: string, alg: string}>} uploadDocument
 * @property {(ids: number[]) => Promise<Array<{id: number, size: number, name: string, caption: string}|null>>} getDocuments
 * @property {(id: number, index: number, options?: {signal?: AbortSignal}) => Promise<Uint8Array>} readPart
 * @property {(ids: number[]) => Promise<void>} deleteMessages
 */
