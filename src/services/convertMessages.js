const MESSAGES = {
    helper_busy: "Helper đang chuyển một video khác. Đợi xong rồi thử lại.",
    disk_full:
        "Ổ đĩa trên máy không đủ chỗ trống để chuyển video này (cần khoảng 2 lần dung lượng tệp).",
    too_large:
        "Video lớn hơn 8 GiB, helper không chuyển được. Hãy tải xuống để xem.",
    no_ffmpeg: "Máy chưa có ffmpeg.",
    timeout: "Chuyển đổi quá 2 giờ nên đã dừng.",
    unsupported_ext: "Định dạng này helper chưa hỗ trợ chuyển.",
    convert_failed:
        "Không chuyển được video này. Tệp có thể bị hỏng hoặc dùng định dạng lạ.",
    helper_missing: "Mất kết nối với helper.",
    stream_unavailable:
        "Trang chưa đọc được tệp từ Telegram. Tải lại trang rồi thử lại.",
};

const STAGES = {
    start: "khởi động việc chuyển đổi",
    upload: "gửi tệp sang helper",
    convert: "chuyển đổi",
};

export function encoderLabel(encoder) {
    switch (encoder) {
        case "h264_nvenc":
        case "h264_amf":
        case "h264_qsv":
            return "Đang chuyển đổi bằng card đồ hoạ…";
        case "copy":
            return "Đang đóng gói lại (rất nhanh)…";
        case "libx264":
            return "Đang chuyển đổi bằng CPU…";
        default:
            return "Đang chuyển đổi…";
    }
}

export function convertMessage(code) {
    return Object.hasOwn(MESSAGES, code)
        ? MESSAGES[code]
        : "Chuyển đổi không thành công.";
}

export function convertStageLabel(stage) {
    return Object.hasOwn(STAGES, stage) ? STAGES[stage] : "không rõ";
}

export function convertDetail({ error, stage, helperState, now = new Date() }) {
    const code = Object.hasOwn(MESSAGES, error?.code) ? error.code : "không rõ";
    const states = {
        ready: "chạy",
        missing: "không thấy",
        lost: "không thấy",
        outdated: "cũ",
        no_extractor: "thiếu ffmpeg",
    };
    const helper = Object.hasOwn(states, helperState)
        ? states[helperState]
        : "không rõ";
    const date = new Date(now);
    const pad = (value) => String(value).padStart(2, "0");
    return `bước: ${convertStageLabel(
        stage,
    )} · mã: ${code} · helper: ${helper} · ${pad(date.getDate())}/${pad(
        date.getMonth() + 1,
    )} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
