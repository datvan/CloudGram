const ERRORS = {
    zip_password: "Sai mật khẩu hoặc file ZIP cần mật khẩu.",
    zip_crc: "File ZIP bị hỏng (sai mã kiểm tra).",
    zip_invalid: "Không đọc được file ZIP này.",
    zip_entries_limit: "File ZIP có quá nhiều mục để giải nén an toàn.",
    zip_deadline: "Giải nén quá lâu nên đã dừng.",
    archive_empty: "Không có mục nào giải nén được an toàn.",
    archive_multivolume:
        "File nén nhiều phần (.part01.rar, .7z.001, ...) chưa được hỗ trợ. Hãy gộp/giải nén bằng chương trình trên máy.",
    archive_scope_changed: "Tài khoản đã thay đổi nên đã dừng giải nén.",
    archive_staging_no_space: "Không đủ dung lượng trống trên máy để giải nén.",
    archive_staging_unsupported:
        "Trình duyệt này chưa hỗ trợ vùng lưu tạm để giải nén.",
    helper_missing:
        "Chưa thấy CloudGram Helper chạy trên máy này. Cài một lần theo hướng dẫn bên dưới rồi thử lại.",
    helper_outdated:
        "CloudGram Helper trên máy đã cũ. Chạy lại lệnh cài bên dưới để cập nhật, rồi thử lại.",
    no_extractor:
        "Máy này chưa có 7-Zip. Cài 7-Zip rồi thử lại (WinRAR riêng chưa đủ).",
    helper_busy:
        "CloudGram Helper đang giải nén file khác. Thử lại sau ít phút.",
    archive_unsafe:
        "File nén chứa đường dẫn hoặc liên kết không an toàn nên không giải nén.",
    corrupt: "Không đọc được file nén này (hỏng hoặc không đúng định dạng).",
    unsupported: "Định dạng hoặc kiểu nén này chưa được hỗ trợ.",
    too_large: "File nén quá lớn hoặc cần quá nhiều dung lượng trống trên máy.",
    timeout: "Giải nén quá lâu nên đã dừng.",
    helper_failed: "CloudGram Helper gặp lỗi khi giải nén.",
};

const mb = (bytes) => `${Math.ceil(bytes / 1048576)} MB`;

export function messageFor(error, { kind } = {}) {
    const noSpace =
        error?.message === "archive_staging_no_space" ||
        error?.name === "QuotaExceededError";
    if (noSpace && Number.isFinite(error?.neededBytes)) {
        const free = Number.isFinite(error.freeBytes)
            ? `, còn trống ${mb(error.freeBytes)}`
            : "";
        return `${ERRORS.archive_staging_no_space} (cần ${mb(
            error.neededBytes,
        )}${free})`;
    }
    if (noSpace) return ERRORS.archive_staging_no_space;
    if (
        (kind === "rar" || kind === "7z") &&
        (error?.code === "zip_password" || error?.message === "zip_password")
    )
        return "Sai mật khẩu hoặc file nén cần mật khẩu.";
    return (
        ERRORS[error?.code] ??
        ERRORS[error?.message] ??
        "Giải nén không thành công."
    );
}

export function progressText(progress, { kind } = {}) {
    const archive = kind === "rar" || kind === "7z" ? "file nén" : "ZIP";
    const percent = (value, total) =>
        total > 0 ? Math.round(((value ?? 0) / total) * 100) : 0;
    switch (progress?.phase) {
        case "finalizing":
            return `Đang lưu trạng thái ${archive} gốc; vui lòng chờ…`;
        case "extract":
            return `Đang giải nén ${progress.index ?? 0}/${progress.total}${
                progress.name ? `: ${progress.name}` : ""
            }`;
        case "upload":
            return `Đã xử lý tải lên ${progress.index ?? 0}/${progress.total}${
                progress.name ? `: ${progress.name}` : ""
            }`;
        case "download":
            return `Đang tải ${archive} về máy…`;
        case "helper-check":
            return "Đang kiểm tra CloudGram Helper…";
        case "helper-send":
            return `Đang gửi lên CloudGram Helper: ${percent(
                progress.sent,
                progress.total,
            )}%`;
        case "helper-extract":
            return `Đang giải nén trên máy: ${percent(
                progress.extractedBytes,
                progress.totalBytes,
            )}%`;
        default:
            return `Đang đọc danh mục ${archive}…`;
    }
}

export function installCommand(origin) {
    return typeof origin === "string"
        ? `irm ${origin.replace(/\/+$/, "")}/helper/install-windows.ps1 | iex`
        : "";
}

export function helperHelp(code) {
    return (
        code === "helper_missing" ||
        code === "helper_outdated" ||
        code === "no_extractor"
    );
}
