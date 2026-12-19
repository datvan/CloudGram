export function canPreviewTrashed(item, previewKind) {
    return (
        !item.trashedAt ||
        (item.type === "file" &&
            item.file_id != null &&
            Boolean(previewKind(item)))
    );
}
