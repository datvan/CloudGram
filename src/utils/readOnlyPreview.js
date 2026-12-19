// A record is read-only if it or any known ancestor is in the trash.
export function isReadOnlyRecord(record, records) {
    const byId =
        records instanceof Map
            ? records
            : new Map(records.map((r) => [r.id, r]));
    const seen = new Set();
    let current = record;
    while (current && !seen.has(current.id)) {
        if (current.trashedAt || current.deleted) return true;
        seen.add(current.id);
        current = current.parent == null ? undefined : byId.get(current.parent);
    }
    return false;
}

export function canPersistPreview(readOnly, record, records) {
    return !readOnly && Boolean(record) && !isReadOnlyRecord(record, records);
}
