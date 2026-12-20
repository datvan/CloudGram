import test from "node:test";
import assert from "node:assert/strict";
import {
    helperHelp,
    runCommand,
    messageFor,
    progressText,
    stageLabel,
    detailLine,
    GENERIC_MESSAGE,
} from "./extractMessages.js";

const zipMessages = {
    zip_password: "Sai mật khẩu hoặc file ZIP cần mật khẩu.",
    zip_crc: "File ZIP bị hỏng (sai mã kiểm tra).",
    zip_invalid: "Không đọc được file ZIP này.",
    zip_entries_limit: "File ZIP có quá nhiều mục để giải nén an toàn.",
    zip_deadline: "Giải nén quá lâu nên đã dừng.",
    archive_empty: "Không có mục nào giải nén được an toàn.",
    archive_scope_changed: "Tài khoản đã thay đổi nên đã dừng giải nén.",
    archive_staging_no_space: "Không đủ dung lượng trống trên máy để giải nén.",
    archive_staging_unsupported:
        "Trình duyệt này chưa hỗ trợ vùng lưu tạm để giải nén.",
};
const helperMessages = {
    helper_missing:
        "Chưa thấy CloudGram Helper chạy trên máy này. Chạy lệnh bên dưới rồi thử lại.",
    helper_outdated:
        "CloudGram Helper trên máy đã cũ. Chạy lại lệnh bên dưới để cập nhật, rồi thử lại.",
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
    aborted: "Giải nén không thành công.",
};

test("stage labels and safe diagnostic details", () => {
    assert.deepEqual(
        [
            "probe",
            "download",
            "send",
            "extract",
            "folder",
            "upload",
            "other",
        ].map(stageLabel),
        [
            "kiểm tra helper",
            "tải file nén từ Telegram",
            "gửi file cho helper",
            "giải nén",
            "tạo thư mục",
            "tải các file lên Telegram",
            "không rõ",
        ],
    );
    const now = new Date(2026, 11, 20, 9, 5);
    assert.equal(
        detailLine({
            error: { code: "corrupt" },
            stage: "extract",
            helperState: "ready",
            now,
        }),
        "bước: giải nén · mã: corrupt · helper: chạy · 20/12 09:05",
    );
    const detail = detailLine({
        error: { message: "secret.rar https://example.com/a password=secret" },
        stage: "send",
        now,
    });
    assert.ok(!detail.includes("secret"));
    assert.ok(!detail.includes("https://"));
    assert.ok(
        !detailLine({ error: { message: "secret" }, now }).includes("secret"),
    );
    for (const [helperState, label] of [
        ["missing", "không thấy"],
        ["outdated", "cũ"],
        ["no_extractor", "thiếu 7-Zip"],
        ["checking", "không rõ"],
    ])
        assert.ok(
            detailLine({ error: {}, helperState, now }).includes(
                `helper: ${label}`,
            ),
        );
});

test("helper command uses the origin without trailing slashes", () => {
    const expected = "irm https://cloudgram.example.com/helper/run.ps1 | iex";
    assert.equal(runCommand("https://cloudgram.example.com"), expected);
    assert.equal(runCommand("https://cloudgram.example.com/"), expected);
    assert.equal(runCommand("https://cloudgram.example.com///"), expected);
    assert.equal(runCommand(null), "");
    assert.equal(runCommand(undefined), "");
});

test("existing ZIP errors retain their exact text and message fallback", () => {
    for (const [code, text] of Object.entries(zipMessages)) {
        assert.equal(messageFor({ code }, { kind: "zip" }), text);
        assert.equal(messageFor({ message: code }, { kind: "zip" }), text);
    }
    assert.equal(
        messageFor(
            { name: "QuotaExceededError", neededBytes: 1048577, freeBytes: 1 },
            { kind: "zip" },
        ),
        "Không đủ dung lượng trống trên máy để giải nén. (cần 2 MB, còn trống 1 MB)",
    );
    assert.equal(
        messageFor(
            { message: "archive_staging_no_space", neededBytes: 1 },
            { kind: "zip" },
        ),
        "Không đủ dung lượng trống trên máy để giải nén. (cần 1 MB)",
    );
    assert.equal(GENERIC_MESSAGE, "Giải nén không thành công.");
    assert.equal(messageFor({}, { kind: "zip" }), GENERIC_MESSAGE);
});

test("helper errors and password prompts have their specified text", () => {
    for (const [code, text] of Object.entries(helperMessages)) {
        assert.equal(messageFor({ code }, { kind: "rar" }), text);
    }
    for (const kind of ["rar", "7z"]) {
        assert.equal(
            messageFor({ code: "zip_password" }, { kind }),
            "Sai mật khẩu hoặc file nén cần mật khẩu.",
        );
    }
});

test("multi-volume archives have a specific message", () => {
    assert.equal(
        messageFor({ code: "archive_multivolume" }),
        "File nén nhiều phần (.part01.rar, .7z.001, ...) chưa được hỗ trợ. Hãy gộp/giải nén bằng chương trình trên máy.",
    );
});

test("helper help is offered only for setup errors", () => {
    for (const code of Object.keys(helperMessages)) {
        assert.equal(
            helperHelp(code),
            ["helper_missing", "helper_outdated", "no_extractor"].includes(
                code,
            ),
        );
    }
    assert.equal(helperHelp(undefined), false);
});

test("ZIP progress retains all original phase strings", () => {
    const options = { kind: "zip" };
    assert.equal(
        progressText({ phase: "download" }, options),
        "Đang tải ZIP về máy…",
    );
    assert.equal(
        progressText({ phase: "read" }, options),
        "Đang đọc danh mục ZIP…",
    );
    assert.equal(
        progressText({ phase: "finalizing" }, options),
        "Đang lưu trạng thái ZIP gốc; vui lòng chờ…",
    );
    assert.equal(
        progressText(
            { phase: "extract", index: 1, total: 3, name: "a" },
            options,
        ),
        "Đang giải nén 1/3: a",
    );
    assert.equal(
        progressText({ phase: "upload", total: 3 }, options),
        "Đã xử lý tải lên 0/3",
    );
    assert.equal(
        progressText({ phase: "unknown" }, options),
        "Đang đọc danh mục ZIP…",
    );
});

test("helper progress reports rounded percentages and handles zero totals", () => {
    const options = { kind: "7z" };
    assert.equal(
        progressText({ phase: "helper-check" }, options),
        "Đang kiểm tra CloudGram Helper…",
    );
    assert.equal(
        progressText({ phase: "download" }, options),
        "Đang tải file nén về máy…",
    );
    assert.equal(
        progressText({ phase: "read" }, options),
        "Đang đọc danh mục file nén…",
    );
    assert.equal(
        progressText({ phase: "helper-send", sent: 1, total: 3 }, options),
        "Đang gửi lên CloudGram Helper: 33%",
    );
    assert.equal(
        progressText({ phase: "helper-send", sent: 1, total: 0 }, options),
        "Đang gửi lên CloudGram Helper: 0%",
    );
    assert.equal(
        progressText(
            { phase: "helper-extract", extractedBytes: 2, totalBytes: 3 },
            options,
        ),
        "Đang giải nén trên máy: 67%",
    );
    assert.equal(
        progressText(
            { phase: "helper-extract", extractedBytes: 2, totalBytes: 0 },
            options,
        ),
        "Đang giải nén trên máy: 0%",
    );
});
