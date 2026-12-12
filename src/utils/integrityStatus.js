export function sameParts(a, b) {
    return (
        Array.isArray(a) &&
        Array.isArray(b) &&
        a.length === b.length &&
        a.every(
            (part, index) =>
                part.id === b[index].id && part.size === b[index].size,
        )
    );
}

export function statusOf(record, formatDateTime) {
    const parts = record.parts ?? [];
    const integrity = record.integrity;
    const time =
        integrity?.checkedAt != null ? formatDateTime(integrity.checkedAt) : "";
    if (integrity?.state === "damaged")
        return {
            tone: "error",
            text: `Phần ${(integrity.badSlices ?? []).join(", ")} bị hỏng hoặc mất. Hãy tải lại tệp gốc.`,
        };
    if (integrity?.state === "quick-ok")
        return {
            tone: "ok",
            text: `Kiểm nhanh: đủ ${parts.length} phần, đúng dung lượng (${time})`,
        };
    if (integrity?.state === "deep-ok") {
        const readback = parts.some((part) => part.hashSource === "readback");
        return {
            tone: "ok",
            text: `Kiểm sâu: ${parts.length} phần khớp mã băm (${time})${readback ? "; mã băm ghi nhận lần đầu khi kiểm, chưa đối chiếu với lúc tải lên" : ""}`,
        };
    }
    if (parts.some((part) => part.partsHash))
        return {
            tone: "warn",
            text: "Đã ghi mã băm lúc tải lên, chưa kiểm tra lại",
        };
    return {
        tone: "none",
        text: "Chưa kiểm tra (tệp tải lên trước khi có kiểm tra toàn vẹn)",
    };
}

export function applyResult(record, result) {
    if (!["quick-ok", "deep-ok", "damaged"].includes(result.state)) return {};
    const { state, checkedAt, level, badSlices } = result;
    const changes = {
        integrity: {
            state,
            checkedAt,
            level,
            ...(badSlices?.length ? { badSlices } : {}),
        },
    };
    if (
        level === "deep" &&
        state === "deep-ok" &&
        result.backfill &&
        sameParts(record.parts, result.parts)
    ) {
        changes.parts = record.parts.map((part, index) =>
            part.partsHash || !result.hashes?.[index]
                ? part
                : { ...part, ...result.hashes[index], hashSource: "readback" },
        );
    }
    return changes;
}
