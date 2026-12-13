const messages = {
    DISABLED: "Tính năng bảo vệ đang tắt.",
    NOT_SPLIT: "Tệp chưa được chia thành nhiều phần.",
    BAD_LEVEL: "Mức bảo vệ không hợp lệ.",
    TOO_MANY: "Tệp có quá nhiều phần để bảo vệ.",
    ALREADY: "Tệp đã được bảo vệ.",
    NO_SPACE: "Không đủ chỗ trống tạm trên máy để xử lý.",
    SOURCE_DAMAGED: "Dữ liệu gốc bị hỏng, không thể tạo bản dự phòng.",
    OFFLINE: "Mất kết nối, hãy thử lại khi có mạng.",
    MISSING: "Không tìm thấy dữ liệu cần xử lý.",
    UPLOAD_MISMATCH: "Dữ liệu tải lên không khớp với bản đã tạo.",
    VERIFY_FAILED: "Không xác minh được dữ liệu đã tải lên.",
    SHAPE: "Thông tin bảo vệ không hợp lệ.",
    COMMIT_FAILED: "Không lưu được thông tin bảo vệ hoặc phục hồi.",
    NO_PARITY: "Tệp không có dữ liệu dự phòng hợp lệ.",
    NOTHING_TO_DO: "Không có phần nào cần phục hồi.",
    INDEX_ONLY: "Chỉ thiếu chỉ mục phục hồi; không có phần nào cần phục hồi.",
    UNKNOWN: "Không thể xác định tình trạng vì thiếu mã băm.",
    UNVERIFIED: "Chưa đủ mã băm để chứng minh dữ liệu nguyên vẹn.",
    UNRECOVERABLE: "Hư hỏng vượt quá khả năng phục hồi của dữ liệu dự phòng.",
    UNVERIFIABLE: "Không thể xác minh dữ liệu đã phục hồi.",
    SOURCE_CHANGED: "Tệp đã thay đổi trong khi xử lý.",
    REBUILD_MISMATCH: "Dữ liệu phục hồi không khớp mã băm gốc.",
};

export function protectErrorMessage(error) {
    if (error?.name === "AbortError" || error?.code === "ABORTED")
        return "Đã dừng thao tác.";
    return (
        messages[error?.code] ??
        "Có lỗi không xác định, dữ liệu gốc không bị thay đổi."
    );
}
