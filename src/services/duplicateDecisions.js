export function validBasename(value) {
    return (
        typeof value === "string" &&
        value.trim() !== "" &&
        value.trim() !== "." &&
        value.trim() !== ".." &&
        !/[\\/]/.test(value) &&
        ![...value].some((char) => {
            const code = char.charCodeAt(0);
            return code < 32 || (code >= 127 && code <= 159);
        })
    );
}

export function decideRemaining(
    decisions,
    index,
    decision,
    applyToAll = false,
) {
    if (!["skip", "keep", "rename"].includes(decision?.action)) {
        throw new Error("Invalid duplicate decision");
    }
    if (applyToAll && decision.action === "rename") {
        throw new Error("Rename cannot apply to all");
    }
    if (decision.action === "rename" && !validBasename(decision.name)) {
        throw new Error("Invalid basename");
    }
    if (!Number.isInteger(index) || index < 0 || index >= decisions.length) {
        throw new Error("Invalid duplicate index");
    }
    return decisions.map((current, i) =>
        i === index || (applyToAll && i > index && !current)
            ? {
                  ...decision,
                  ...(decision.action === "rename"
                      ? { name: decision.name.trim() }
                      : {}),
              }
            : current,
    );
}

export function applyDuplicateDecisions(items, decisions) {
    if (items.length !== decisions.length)
        throw new Error("Missing duplicate decision");
    return items.flatMap((item, index) => {
        const decision = decisions[index];
        if (
            !decision ||
            !["skip", "keep", "rename"].includes(decision.action)
        ) {
            throw new Error("Invalid duplicate decision");
        }
        if (decision.action === "skip") return [];
        if (decision.action === "rename" && !validBasename(decision.name)) {
            throw new Error("Invalid basename");
        }
        const file = item.file;
        const path = item.path || file.webkitRelativePath || file.name;
        const name =
            decision.action === "rename"
                ? decision.name.trim()
                : path.split("/").pop();
        return [
            {
                ...item,
                file,
                name,
                path: path.slice(0, path.lastIndexOf("/") + 1) + name,
            },
        ];
    });
}
