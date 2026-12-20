export function createRangeReader(record, { readRange } = {}) {
    return async (start, end) => {
        if (end <= start || (record.size != null && start >= record.size))
            return new Uint8Array(0);
        const read = readRange ?? (await import("./stream.js")).readRange;
        let from = start;
        let output;
        while (from < end) {
            const result = await read(record, from, end - 1);
            if (!output)
                output = new Uint8Array(Math.min(end, result.size) - start);
            const bytes = new Uint8Array(result.bytes);
            if (!bytes.length) throw new Error("File truncated");
            output.set(bytes, from - start);
            from += bytes.length;
            if (from >= result.size) break;
        }
        return output;
    };
}
