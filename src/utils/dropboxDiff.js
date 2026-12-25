const normal = (path) => path.normalize("NFC");

/** Plan additions without changing records or downloading modified files. */
export function planDropboxUpdate(records, rootId, files) {
    const byId = new Map(
        records.filter((r) => !r.deleted).map((r) => [r.id, r]),
    );
    const paths = new Map();
    const hidden = new Map();
    const resolve = (record) => {
        const chain = [];
        const seen = new Set();
        let node = record;
        while (node && !hidden.has(node.id) && !seen.has(node.id)) {
            seen.add(node.id);
            chain.push(node);
            node = byId.get(node.parent);
        }
        let isHidden = node ? hidden.get(node.id) ?? true : false;
        let path = node ? paths.get(node.id) ?? null : null;
        while (chain.length) {
            const item = chain.pop();
            isHidden = isHidden || Boolean(item.trashedAt);
            hidden.set(item.id, isHidden);
            if (item.id === rootId) path = "";
            else if (path !== null && item.name && item.type === "folder")
                path = path
                    ? `${path}/${normal(item.name)}`
                    : normal(item.name);
            else path = null;
            paths.set(item.id, path);
        }
    };
    const source = new Map();
    const current = new Map();
    const add = (map, path, record) => {
        const previous = map.get(path);
        if (!previous || (previous.file_id == null && record.file_id != null))
            map.set(path, record);
    };
    for (const record of records) {
        if (record.deleted || record.type !== "file" || !record.name) continue;
        resolve(record);
        if (
            record.dropbox?.root === rootId &&
            typeof record.dropbox.path === "string"
        )
            add(source, normal(record.dropbox.path), record);
        const parentPath = paths.get(record.parent);
        if (!hidden.get(record.id) && parentPath != null) {
            const path = parentPath
                ? `${parentPath}/${normal(record.name)}`
                : normal(record.name);
            if (
                record.dropbox?.root !== rootId ||
                normal(record.dropbox.path ?? "") === path
            )
                add(current, path, record);
        }
    }
    const fresh = [],
        changed = [],
        adopt = [];
    let kept = 0;
    for (const file of files) {
        const path = normal(file.path);
        const fromSource = source.get(path);
        const match = fromSource ?? current.get(path);
        if (!match) fresh.push({ path: file.path, size: file.size });
        else {
            if (!fromSource)
                adopt.push({
                    id: match.id,
                    path: file.path,
                    size:
                        match.file_id != null && match.size !== file.size
                            ? match.size
                            : file.size,
                });
            if (match.file_id == null) {
                if (hidden.get(match.id)) kept++;
                else
                    fresh.push({
                        path: file.path,
                        size: file.size,
                        recordId: match.id,
                    });
            } else if (
                (fromSource ? match.dropbox.size : match.size) === file.size
            )
                kept++;
            else changed.push(file.path);
        }
    }
    return { fresh, kept, changed, adopt };
}
