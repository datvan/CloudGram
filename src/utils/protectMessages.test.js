import test from "node:test";
import assert from "node:assert/strict";
import { protectErrorMessage } from "./protectMessages.js";

test("maps all protection and recovery errors", () => {
    assert.equal(
        protectErrorMessage({ code: "UNVERIFIED" }),
        "Chưa đủ mã băm để chứng minh dữ liệu nguyên vẹn.",
    );
    const codes =
        "DISABLED NOT_SPLIT BAD_LEVEL TOO_MANY ALREADY NO_SPACE SOURCE_DAMAGED OFFLINE MISSING UPLOAD_MISMATCH VERIFY_FAILED SHAPE COMMIT_FAILED NO_PARITY NOTHING_TO_DO INDEX_ONLY UNKNOWN UNRECOVERABLE UNVERIFIABLE SOURCE_CHANGED REBUILD_MISMATCH".split(
            " ",
        );
    const fallback = protectErrorMessage({ code: "unexpected" });
    for (const code of codes) {
        assert.ok(protectErrorMessage({ code }).length > 0, code);
        assert.notEqual(protectErrorMessage({ code }), fallback, code);
    }
    assert.equal(
        protectErrorMessage({ name: "AbortError" }),
        "Đã dừng thao tác.",
    );
    assert.equal(
        fallback,
        "Có lỗi không xác định, dữ liệu gốc không bị thay đổi.",
    );
});
