export function createHashIndex({ getSnapshot, getScope }) {
    let scope;
    let snapshot;
    let sizes = new Map();
    let hashes = new Map();

    function clear() {
        scope = undefined;
        snapshot = undefined;
        sizes = new Map();
        hashes = new Map();
    }

    function refresh() {
        const currentScope = getScope();
        if (currentScope === null) {
            clear();
            return;
        }
        const currentSnapshot = getSnapshot();
        if (scope === currentScope && snapshot === currentSnapshot) return;
        clear();
        scope = currentScope;
        snapshot = currentSnapshot;

        const children = new Map();
        const hidden = new Set();
        const queue = [];
        for (const record of snapshot.records) {
            if (record.parent != null) {
                if (!children.has(record.parent))
                    children.set(record.parent, []);
                children.get(record.parent).push(record.id);
            }
            if (record.trashedAt || record.deleted) queue.push(record.id);
        }
        for (let i = 0; i < queue.length; i++) {
            const id = queue[i];
            if (hidden.has(id)) continue;
            hidden.add(id);
            for (const child of children.get(id) ?? []) queue.push(child);
        }
        for (const record of snapshot.records) {
            if (
                record.type !== "file" ||
                record.file_id == null ||
                hidden.has(record.id) ||
                !Number.isSafeInteger(record.size) ||
                record.size < 0
            )
                continue;
            if (!sizes.has(record.size)) sizes.set(record.size, []);
            sizes.get(record.size).push(record);
            if (
                typeof record.sha256 !== "string" ||
                !/^[0-9a-f]{64}$/.test(record.sha256) ||
                record.hashedSize !== record.size
            )
                continue;
            if (!hashes.has(record.size)) hashes.set(record.size, new Map());
            const byHash = hashes.get(record.size);
            if (!byHash.has(record.sha256)) byHash.set(record.sha256, []);
            byHash.get(record.sha256).push(record);
        }
    }

    return {
        lookupSize(size) {
            refresh();
            return [...(sizes.get(size) ?? [])];
        },
        lookupHash(size, sha256) {
            refresh();
            return [...(hashes.get(size)?.get(sha256) ?? [])];
        },
        clear,
    };
}
