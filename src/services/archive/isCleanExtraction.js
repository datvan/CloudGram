export function isCleanExtraction(result, { trashOriginal }) {
    return (
        !result.cancelled &&
        result.failed === 0 &&
        result.rejected === 0 &&
        !result.cleanupError &&
        !result.sourceTrashError &&
        !result.sourceTrashUncertain &&
        !result.sourceTrashRollbackError &&
        (!trashOriginal || result.sourceTrashed === true)
    );
}
