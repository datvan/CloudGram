import test from "node:test";
import assert from "node:assert/strict";
import {
    convertDetail,
    convertMessage,
    convertStageLabel,
    encoderLabel,
} from "./convertMessages.js";

const messages = {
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

for (const [code, message] of Object.entries(messages)) {
    test(`message for ${code}`, () =>
        assert.equal(convertMessage(code), message));
}

test("unknown codes and messages are not echoed", () => {
    const secret = "token=secret123 private-video.mkv";
    assert.equal(convertMessage(secret), "Chuyển đổi không thành công.");
    assert.equal(convertMessage("toString"), "Chuyển đổi không thành công.");
    const detail = convertDetail({
        error: { code: secret, message: secret },
        stage: secret,
        helperState: secret,
        now: new Date(2026, 0, 2, 3, 4),
    });
    assert.equal(
        detail,
        "bước: không rõ · mã: không rõ · helper: không rõ · 02/01 03:04",
    );
    assert.ok(!detail.includes(secret));
});

test("encoder labels", () => {
    for (const encoder of ["h264_nvenc", "h264_amf", "h264_qsv"]) {
        assert.equal(
            encoderLabel(encoder),
            "Đang chuyển đổi bằng card đồ hoạ…",
        );
    }
    assert.equal(encoderLabel("copy"), "Đang đóng gói lại (rất nhanh)…");
    assert.equal(encoderLabel("libx264"), "Đang chuyển đổi bằng CPU…");
    assert.equal(encoderLabel(undefined), "Đang chuyển đổi…");
    assert.equal(encoderLabel("unknown"), "Đang chuyển đổi…");
});

test("stage labels", () => {
    assert.equal(convertStageLabel("start"), "khởi động việc chuyển đổi");
    assert.equal(convertStageLabel("upload"), "gửi tệp sang helper");
    assert.equal(convertStageLabel("convert"), "chuyển đổi");
    assert.equal(convertStageLabel("toString"), "không rõ");
});

test("detail includes only the known code, stage and helper state", () => {
    assert.equal(
        convertDetail({
            error: { code: "disk_full", message: "token=secret private.mkv" },
            stage: "convert",
            helperState: "ready",
            now: new Date(2026, 10, 9, 8, 7),
        }),
        "bước: chuyển đổi · mã: disk_full · helper: chạy · 09/11 08:07",
    );
});
