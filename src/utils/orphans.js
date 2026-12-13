import { allMessageIdsOf } from "./recoveryIds.js";

export function unreferencedOrphans(orphans, snapshot) {
    const referenced = new Set(snapshot.records
        .filter((record) => record?.type === "file" && !record.deleted)
        .flatMap(allMessageIdsOf));
    return orphans.filter((id) => !referenced.has(id));
}
