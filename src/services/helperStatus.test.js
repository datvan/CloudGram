import test from "node:test";
import assert from "node:assert/strict";
import {
    classifyHelper,
    createHelperWatcher,
    describeHelperState,
} from "./helperStatus.js";
import { probeExtractHelper } from "./extractHelper.js";

const tick = () => new Promise((resolve) => globalThis.setImmediate(resolve));
function clock() {
    let id = 0;
    let time = 0;
    const tasks = new Map();
    return {
        setTimeout(fn, delay) {
            tasks.set(++id, { fn, at: time + delay });
            return id;
        },
        clearTimeout(key) {
            tasks.delete(key);
        },
        async advance(ms) {
            const end = time + ms;
            let next = [...tasks.entries()].sort(
                (a, b) => a[1].at - b[1].at,
            )[0];
            while (next && next[1].at <= end) {
                time = next[1].at;
                tasks.delete(next[0]);
                next[1].fn();
                await tick();
                next = [...tasks.entries()].sort(
                    (a, b) => a[1].at - b[1].at,
                )[0];
            }
            time = end;
        },
        get size() {
            return tasks.size;
        },
    };
}

test("classifies archive and video probe results", () => {
    for (const result of [
        null,
        { status: "unreachable" },
        { status: "missing" },
    ])
        assert.equal(classifyHelper({ need: "archive", result }), "missing");
    assert.equal(
        classifyHelper({ need: "archive", result: { status: "outdated" } }),
        "outdated",
    );
    assert.equal(
        classifyHelper({ need: "archive", result: { status: "no_extractor" } }),
        "no_extractor",
    );
    const result = { status: "ready", formats: { "7z": true, rar: false } };
    assert.equal(classifyHelper({ need: "archive", result }), "ready");
    assert.equal(
        classifyHelper({ need: "archive", result, format: "rar" }),
        "no_extractor",
    );
    assert.equal(classifyHelper({ need: "video", result: null }), "missing");
    assert.equal(
        classifyHelper({
            need: "video",
            result: { ffmpeg: true, ffprobe: false },
        }),
        "no_extractor",
    );
    assert.equal(
        classifyHelper({
            need: "video",
            result: { ffmpeg: true, ffprobe: true },
        }),
        "ready",
    );
});

test("classifies conversion helper capabilities", () => {
    const classify = (result) => classifyHelper({ need: "convert", result });
    assert.equal(classify(null), "missing");
    assert.equal(classify({ status: "unreachable" }), "missing");
    assert.equal(classify({ status: "outdated", convert: true }), "outdated");
    assert.equal(classify({ status: "ready" }), "outdated");
    assert.equal(classify({ status: "no_extractor" }), "outdated");
    assert.equal(classify({ convert: true, ffmpeg: true }), "no_extractor");
    assert.equal(classify({ convert: true, ffprobe: true }), "no_extractor");
    assert.equal(
        classify({ convert: true, ffmpeg: true, ffprobe: true }),
        "ready",
    );
});

test("describes conversion helper states", () => {
    const get = (state) => describeHelperState(state, { need: "convert" });
    assert.equal(
        get("missing").title,
        "Chưa chạy helper. Cần helper để chuyển video xem trước.",
    );
    assert.equal(get("ready").subtitle, "ffmpeg: có · sẵn sàng chuyển video");
    assert.equal(
        get("no_extractor").title,
        "Helper đang chạy nhưng máy chưa có ffmpeg",
    );
    assert.equal(
        get("no_extractor").subtitle,
        "Cần ffmpeg để chuyển video xem trước. Cài xong không cần chạy lại helper.",
    );
    assert.ok(
        get("lost").subtitle.includes(
            'khi thấy "Helper đang chạy" thì mở lại video',
        ),
    );
    assert.ok(!get("lost").subtitle.includes("Giải nén lại"));
});

test("classifies real archive probe responses and network errors", async () => {
    const response = (status, data) => async () => ({
        status,
        ok: status === 200,
        json: async () => data,
    });
    for (const [fetch, expected] of [
        [
            async () => {
                throw new Error("network");
            },
            "missing",
        ],
        [response(404), "outdated"],
        [response(200, { protocol: 0 }), "outdated"],
        [response(200, { protocol: 1, formats: {} }), "no_extractor"],
        [response(200, { protocol: 1, formats: { rar: true } }), "ready"],
    ]) {
        const result = await probeExtractHelper({ fetch });
        assert.equal(classifyHelper({ need: "archive", result }), expected);
    }
});

test("watcher checks the requested archive format", async () => {
    const states = [];
    const watcher = createHelperWatcher({
        need: "archive",
        format: "rar",
        probe: async () => ({
            status: "ready",
            formats: { "7z": true, rar: false },
        }),
        onChange: (state) => states.push(state),
    });
    watcher.start();
    await tick();
    assert.equal(states.at(-1), "no_extractor");
    watcher.stop();
});

test("polls until ready, emits only changes, and refreshes immediately", async () => {
    const timers = clock();
    const events = [];
    let calls = 0;
    let result = { status: "unreachable" };
    const watcher = createHelperWatcher({
        need: "archive",
        ...timers,
        probe: async () => {
            calls++;
            return result;
        },
        onChange: (...args) => events.push(args),
    });
    watcher.start();
    await tick();
    assert.equal(calls, 1);
    await timers.advance(2000);
    assert.equal(calls, 2);
    assert.equal(events.length, 2);
    result = { status: "unreachable", detail: "changed" };
    watcher.refresh();
    await tick();
    assert.equal(events.length, 3);
    result = { status: "outdated" };
    watcher.refresh();
    await tick();
    assert.equal(calls, 4);
    assert.equal(events.at(-1)[0], "outdated");
    result = { status: "ready", formats: { rar: true } };
    await timers.advance(2000);
    assert.equal(events.at(-1)[0], "ready");
    assert.equal(timers.size, 0);
    await timers.advance(10000);
    assert.equal(calls, 5);
    watcher.stop();
});

test("never overlaps, queues refresh, and ignores stopped answers", async () => {
    const timers = clock();
    const events = [];
    const answers = [];
    let calls = 0;
    const watcher = createHelperWatcher({
        need: "archive",
        ...timers,
        probe: () => {
            calls++;
            return new Promise((resolve) => answers.push(resolve));
        },
        onChange: (...args) => events.push(args),
    });
    watcher.start();
    watcher.refresh();
    watcher.refresh();
    await timers.advance(10000);
    assert.equal(calls, 1);
    answers.shift()({ status: "unreachable" });
    await tick();
    assert.equal(calls, 2);
    watcher.stop();
    answers.shift()({ status: "ready" });
    await tick();
    assert.deepEqual(
        events.map(([state]) => state),
        ["checking", "missing"],
    );
    assert.equal(timers.size, 0);
});

test("refresh resolves with the next probe state", async () => {
    let result = { status: "ready" };
    const watcher = createHelperWatcher({
        need: "archive",
        probe: async () => result,
        onChange: () => {},
    });
    watcher.start();
    await tick();
    result = { status: "outdated" };
    assert.equal(await watcher.refresh(), "outdated");
    watcher.stop();
    assert.equal(await watcher.refresh(), undefined);
});

test("refresh during a probe waits for a fresh non-overlapping probe", async () => {
    const answers = [];
    let calls = 0;
    const watcher = createHelperWatcher({
        need: "archive",
        probe: () => {
            calls++;
            return new Promise((resolve) => answers.push(resolve));
        },
        onChange: () => {},
    });
    watcher.start();
    const first = watcher.refresh();
    const second = watcher.refresh();
    assert.equal(calls, 1);
    answers.shift()({ status: "ready" });
    await tick();
    assert.equal(calls, 2);
    answers.shift()({ status: "outdated" });
    assert.deepEqual(await Promise.all([first, second]), [
        "outdated",
        "outdated",
    ]);
    watcher.stop();
});

test("stopping resolves an outstanding refresh with undefined", async () => {
    const watcher = createHelperWatcher({
        need: "archive",
        probe: () => new Promise(() => {}),
        onChange: () => {},
    });
    watcher.start();
    const result = watcher.refresh();
    watcher.stop();
    assert.equal(await result, undefined);
});

test("hidden tabs pause and resume, including a late probe", async () => {
    const timers = clock();
    let hidden = true;
    let calls = 0;
    let resolve;
    const events = [];
    const watcher = createHelperWatcher({
        need: "archive",
        ...timers,
        isHidden: () => hidden,
        probe: () => {
            calls++;
            return new Promise((done) => {
                resolve = done;
            });
        },
        onChange: (state) => events.push(state),
    });
    watcher.start();
    assert.equal(calls, 0);
    hidden = false;
    watcher.resume();
    hidden = true;
    resolve({ status: "ready" });
    await tick();
    assert.deepEqual(events, ["checking"]);
    hidden = false;
    watcher.resume();
    assert.equal(calls, 2);
    resolve({ status: "unreachable" });
    await tick();
    hidden = true;
    await timers.advance(2000);
    assert.equal(calls, 2);
    hidden = false;
    watcher.resume();
    assert.equal(calls, 3);
    watcher.stop();
    resolve({ status: "ready" });
    await tick();
});

test("describes all states for both needs", () => {
    for (const need of ["archive", "video"]) {
        const get = (state) => describeHelperState(state, { need });
        assert.equal(get("checking").title, "Đang tìm helper trên máy…");
        assert.equal(
            get("missing").title,
            need === "archive"
                ? "Chưa chạy helper. Cần helper để giải nén .rar/.7z."
                : "Chưa chạy helper. Cần helper để tách video.",
        );
        assert.deepEqual(get("missing").steps, [
            "Mở PowerShell (nhấn phím Windows, gõ PowerShell, Enter).",
            "Dán lệnh dưới đây rồi Enter.",
            "Giữ cửa sổ PowerShell mở. Trang này tự nhận ra, không cần làm gì thêm.",
        ]);
        assert.equal(
            get("missing").waiting,
            "Đang chờ helper… tự kiểm tra lại mỗi 2 giây",
        );
        assert.equal(
            get("missing").tipTitle,
            "Đã chạy lệnh mà vẫn không thấy?",
        );
        assert.ok(get("missing").tipBody.includes('"Mạng cục bộ"'));
        assert.equal(
            get("outdated").title,
            "Helper trên máy đã cũ. Chạy lại lệnh để cập nhật.",
        );
        assert.equal(
            get("outdated").subtitle,
            "Dán vào PowerShell mới. Lệnh tự thay bản cũ đang chạy.",
        );
        assert.equal(
            get("no_extractor").title,
            need === "archive"
                ? "Helper đang chạy nhưng máy chưa có 7-Zip"
                : "Helper đang chạy nhưng máy chưa có ffmpeg",
        );
        assert.equal(
            get("no_extractor").subtitle,
            need === "archive"
                ? "Cần 7-Zip để mở .rar/.7z. Cài xong không cần chạy lại helper."
                : "Cần ffmpeg để tách video. Cài xong không cần chạy lại helper.",
        );
        assert.equal(get("ready").title, "Helper đang chạy");
        assert.equal(
            get("ready").subtitle,
            need === "archive"
                ? "7-Zip: có · sẵn sàng giải nén"
                : "ffmpeg: có · sẵn sàng tách video",
        );
        assert.equal(get("lost").title, "Mất kết nối với helper giữa chừng");
        assert.equal(
            get("lost").subtitle,
            'Có thể cửa sổ PowerShell đã bị đóng. File đã tải lên một phần sẽ được dọn. Chạy lại lệnh bên dưới, khi thấy "Helper đang chạy" thì bấm Giải nén lại.',
        );
    }
});
