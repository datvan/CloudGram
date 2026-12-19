export function samePlan(a, b) {
    if (a.length !== b.length) return false;
    const ids = new Set(a);
    return (
        ids.size === a.length &&
        new Set(b).size === b.length &&
        b.every((id) => ids.has(id))
    );
}

export function isCleanable(result, context, runId) {
    return Boolean(
        result &&
            result.runId === runId &&
            result.scanContext === context &&
            result.status === "complete" &&
            result.unscanned === 0 &&
            result.isCurrent(),
    );
}

// Select only independently trashable records from a current, completed scan.
export function chooseKeepers(result, records, now = Date.now()) {
    const plan = { groups: [], ids: [], bytes: 0, skipped: 0 };
    if (
        !result ||
        result.status !== "complete" ||
        result.unscanned > 0 ||
        !result.isCurrent()
    ) {
        plan.skipped = result?.groups.length ?? 0;
        return plan;
    }
    const byId = new Map(records.map((record) => [record.id, record]));
    const activeShare = (record) =>
        record.share &&
        (!record.share.expiresAt || record.share.expiresAt > now);
    const visible = (record) => {
        const seen = new Set();
        let cursor = record;
        while (cursor) {
            if (cursor.deleted || cursor.trashedAt || seen.has(cursor.id))
                return false;
            seen.add(cursor.id);
            if (cursor.parent == null) return true;
            cursor = byId.get(cursor.parent);
            if (!cursor || cursor.type !== "folder") return false;
        }
        return false;
    };
    const linkedSources = new Set(
        records.filter((r) => r.convertedFrom).map((r) => r.convertedFrom),
    );
    for (const group of result.groups) {
        const members = group.items.map(({ record }) => byId.get(record.id));
        const hash = members[0]?.sha256;
        const valid =
            group.items.length > 1 &&
            /^[0-9a-f]{64}$/.test(hash ?? "") &&
            members.every((record, index) => {
                const scanned = group.items[index].record;
                return (
                    record &&
                    record.type === "file" &&
                    record.file_id != null &&
                    !record.pending &&
                    visible(record) &&
                    record.size === group.size &&
                    record.sha256 === hash &&
                    record.hashedSize === group.size &&
                    (!scanned.sha256 ||
                        (scanned.sha256 === hash &&
                            scanned.hashedSize === group.size)) &&
                    scanned.size === group.size
                );
            });
        if (!valid) {
            plan.skipped++;
            continue;
        }
        const eligible = members.filter(
            (record) => !record.convertedFrom && !linkedSources.has(record.id),
        );
        const shared = members.filter(activeShare);
        const ordered = [...eligible].sort(
            (a, b) =>
                (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity) ||
                (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
        const keep = shared.length ? shared : [ordered[0] ?? members[0]];
        const keepIds = new Set(keep.map((record) => record.id));
        const targets = eligible.filter(
            (record) => !keepIds.has(record.id) && !activeShare(record),
        );
        if (!targets.length) {
            plan.skipped++;
            continue;
        }
        plan.groups.push({
            keep: members.filter((record) => !targets.includes(record)),
            targets,
        });
        plan.ids.push(...targets.map((record) => record.id));
        plan.bytes += targets.length * group.size;
    }
    return plan;
}
