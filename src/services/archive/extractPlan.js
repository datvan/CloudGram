// Names are display labels only. Staging must address entries by opaque IDs.
export function planArchiveEntries(entries, { maxDepth = 32 } = {}) {
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 1)
        throw new RangeError("Invalid maxDepth");
    const folders = [];
    const files = [];
    const outcomes = [];
    const usedIds = new Set();
    const children = new Map([[null, new Map()]]);
    const directories = new Map();
    let nextId = 0;
    const fold = (name) => name.toUpperCase().toLowerCase().normalize("NFC");
    const add = (parentId, name, directory, entryId, size) => {
        const siblings = children.get(parentId);
        let label = name;
        let suffix = 2;
        while (siblings.has(fold(label))) label = `${name} (${suffix++})`;
        const node = { id: `archive-${nextId++}`, parentId, name: label };
        if (entryId !== undefined) node.entryId = entryId;
        if (directory) {
            folders.push(node);
            children.set(node.id, new Map());
        } else {
            node.size = size;
            files.push(node);
        }
        siblings.set(fold(label), node);
        return node;
    };
    for (const entry of entries) {
        const { id, name, size, directory, symlink, type } = entry;
        let reason;
        if (
            (typeof id !== "string" && !Number.isSafeInteger(id)) ||
            usedIds.has(id)
        )
            reason = "invalid_or_duplicate_id";
        else if (
            typeof name !== "string" ||
            typeof directory !== "boolean" ||
            (!directory && (!Number.isSafeInteger(size) || size < 0))
        )
            reason = "invalid_metadata";
        else if (
            symlink ||
            (type != null && type !== "file" && type !== "directory") ||
            (type === "file" && directory) ||
            (type === "directory" && !directory)
        )
            reason = "unsupported_type";
        else if (
            name.startsWith("/") ||
            name.startsWith("\\") ||
            /^[a-zA-Z]:/.test(name)
        )
            reason = "absolute_path";
        else if (/\p{Cc}/u.test(name)) reason = "control_character";
        const normalized =
            typeof name === "string"
                ? name.replaceAll("\\", "/").normalize("NFC")
                : "";
        const rawParts = (
            typeof name === "string" ? name.replaceAll("\\", "/") : ""
        )
            .split("/")
            .filter((part) => part && part !== ".");
        const parts = rawParts.map((part) => part.normalize("NFC"));
        if (!reason && parts.includes("..")) reason = "traversal";
        if (!reason && !parts.length) reason = "empty_path";
        if (!reason && parts.length - (directory ? 0 : 1) > maxDepth)
            reason = "depth_limit";
        if (reason) {
            outcomes.push({ entryId: id, status: "rejected", reason });
            continue;
        }
        usedIds.add(id);
        let parentId = null;
        const changed =
            normalized !== name || parts.join("/") !== name.replace(/\/$/, "");
        let renamed = false;
        let node;
        const prefix = [];
        for (let i = 0; i < parts.length; i++) {
            const isDirectory = i < parts.length - 1 || directory;
            prefix.push(rawParts[i]);
            const key = JSON.stringify(prefix);
            node = isDirectory ? directories.get(key) : undefined;
            if (node && i === parts.length - 1 && node.entryId !== undefined)
                node = undefined;
            if (!node) {
                node = add(
                    parentId,
                    parts[i],
                    isDirectory,
                    i === parts.length - 1 ? id : undefined,
                    size,
                );
                if (isDirectory && !directories.has(key))
                    directories.set(key, node);
            } else if (i === parts.length - 1) node.entryId = id;
            if (node.name !== parts[i]) renamed = true;
            parentId = node.id;
        }
        outcomes.push({
            entryId: id,
            status: changed || renamed ? "sanitized" : "accepted",
            nodeId: node.id,
            renamed,
        });
    }
    return { folders, files, outcomes };
}
