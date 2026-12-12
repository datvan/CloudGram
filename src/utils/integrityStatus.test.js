import test from "node:test";
import assert from "node:assert/strict";
import { applyResult, statusOf } from "./integrityStatus.js";

const parts = [
    {
        id: 1,
        size: 10,
        partsHash: "existing",
        alg: "old",
        hashSource: "upload",
    },
    { id: 2, size: 20 },
];
const format = (time) => `time ${time}`;

test("status describes old, hashed, quick, deep and damaged records", () => {
    assert.deepEqual(statusOf({ parts: [{ id: 1 }] }, format), {
        tone: "none",
        text: "Chưa kiểm tra (tệp tải lên trước khi có kiểm tra toàn vẹn)",
    });
    assert.deepEqual(statusOf({ parts }, format), {
        tone: "warn",
        text: "Đã ghi mã băm lúc tải lên, chưa kiểm tra lại",
    });
    assert.deepEqual(
        statusOf(
            { parts, integrity: { state: "quick-ok", checkedAt: 42 } },
            format,
        ),
        {
            tone: "ok",
            text: "Kiểm nhanh: đủ 2 phần, đúng dung lượng (time 42)",
        },
    );
    assert.deepEqual(
        statusOf(
            { parts, integrity: { state: "deep-ok", checkedAt: 42 } },
            format,
        ),
        { tone: "ok", text: "Kiểm sâu: 2 phần khớp mã băm (time 42)" },
    );
    assert.match(
        statusOf(
            {
                parts: [parts[0], { ...parts[1], hashSource: "readback" }],
                integrity: { state: "deep-ok", checkedAt: 42 },
            },
            format,
        ).text,
        /mã băm ghi nhận lần đầu khi kiểm, chưa đối chiếu với lúc tải lên/,
    );
    assert.deepEqual(
        statusOf(
            { parts, integrity: { state: "damaged", badSlices: [1, 2] } },
            format,
        ),
        {
            tone: "error",
            text: "Phần 1, 2 bị hỏng hoặc mất. Hãy tải lại tệp gốc.",
        },
    );
});

test("backfills only successful deep checks against unchanged parts", () => {
    const record = { parts };
    const result = {
        state: "deep-ok",
        level: "deep",
        checkedAt: 42,
        backfill: true,
        parts: parts.map((part) => ({ ...part })),
        hashes: [
            { partsHash: "different", alg: "new" },
            { partsHash: "new", alg: "new" },
        ],
    };
    const changes = applyResult(record, result);
    assert.deepEqual(changes.integrity, {
        state: "deep-ok",
        level: "deep",
        checkedAt: 42,
    });
    assert.strictEqual(changes.parts[0], parts[0]);
    assert.deepEqual(changes.parts[1], {
        ...parts[1],
        partsHash: "new",
        alg: "new",
        hashSource: "readback",
    });
    for (const variant of [
        { state: "damaged" },
        { state: "quick-ok", level: "quick" },
        { backfill: false },
        { parts: [{ id: 9, size: 10 }, parts[1]] },
        { parts: [parts[0], { id: 2, size: 21 }] },
    ]) {
        assert.equal(
            Object.hasOwn(
                applyResult(record, { ...result, ...variant }),
                "parts",
            ),
            false,
        );
    }
    assert.deepEqual(applyResult(record, { ...result, state: "unknown" }), {});
    assert.deepEqual(
        applyResult(record, { ...result, state: "damaged", badSlices: [2] })
            .integrity.badSlices,
        [2],
    );
});
