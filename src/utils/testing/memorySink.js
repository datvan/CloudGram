import { PART } from "../../services/documentStore.js";

export function createMemorySink() {
    const entries = [];
    return {
        open(name) {
            let data = new Uint8Array(0);
            let discarded = false;
            let finalized = false;
            const entry = {
                name,
                get size() {
                    return data.length;
                },
                async append(bytes) {
                    if (discarded || finalized) throw new Error("Sink closed");
                    const next = new Uint8Array(data.length + bytes.length);
                    next.set(data);
                    next.set(bytes, data.length);
                    data = next;
                },
                async finalize() {
                    if (discarded || finalized) throw new Error("Sink closed");
                    finalized = true;
                    return {
                        size: data.length,
                        async readPart(index) {
                            return data.slice(index * PART, (index + 1) * PART);
                        },
                    };
                },
                async discard() {
                    if (discarded) return;
                    discarded = true;
                    data = new Uint8Array(0);
                    entries.splice(entries.indexOf(entry), 1);
                },
            };
            entries.push(entry);
            return entry;
        },
        list: () => [...entries],
    };
}
