import { probeExtractHelper } from "./extractHelper.js";

export const BRAVE_LOCALHOST_SETTINGS =
    "brave://settings/content/localhostAccess";

// The video client keeps its own request headers and timeout.
async function defaultProbe(need) {
    if (need === "archive") return probeExtractHelper();
    const { helperStatus } = await import("./splitHelper.js");
    return helperStatus();
}

export function classifyHelper({ need, result, format }) {
    if (
        !result ||
        result.status === "unreachable" ||
        result.status === "missing"
    )
        return "missing";
    if (result.status === "outdated") return "outdated";
    if (result.status === "no_extractor") return "no_extractor";
    if (need === "video")
        return result.ffmpeg && result.ffprobe ? "ready" : "no_extractor";
    if (format && !result.formats?.[format]) return "no_extractor";
    return result.status === "ready" ? "ready" : "missing";
}

export function createHelperWatcher({
    need,
    format,
    probe = defaultProbe,
    onChange,
    intervalMs = 2000,
    setTimeout: setTimer = globalThis.setTimeout,
    clearTimeout: clearTimer = globalThis.clearTimeout,
    isHidden = () => false,
}) {
    let active = false;
    let generation = 0;
    let timer = null;
    let inFlight = false;
    let pending = false;
    let waiting = [];
    let probing = [];
    let previous;

    function cancelTimer() {
        if (timer !== null) clearTimer(timer);
        timer = null;
    }
    function emit(state, details) {
        const key = JSON.stringify([state, details]);
        if (key !== previous) {
            previous = key;
            onChange(state, details);
        }
    }
    async function run() {
        cancelTimer();
        if (!active || isHidden()) return;
        if (inFlight) {
            pending = true;
            return;
        }
        inFlight = true;
        probing = waiting;
        waiting = [];
        const current = generation;
        let result;
        try {
            result = await probe(need);
        } catch {
            result = null;
        }
        inFlight = false;
        let state;
        if (active && current === generation && !isHidden()) {
            state = classifyHelper({ need, result, format });
            emit(state, result ?? null);
            if (
                active &&
                current === generation &&
                state !== "ready" &&
                !pending &&
                !isHidden()
            )
                timer = setTimer(run, intervalMs);
        }
        const completed = probing;
        probing = [];
        if (active && current === generation && isHidden()) {
            waiting = [...completed, ...waiting];
        } else {
            for (const resolve of completed)
                resolve(active && current === generation ? state : undefined);
        }
        if (pending && active && !isHidden()) {
            pending = false;
            run();
        }
    }
    return {
        start() {
            if (active) return;
            active = true;
            generation++;
            previous = undefined;
            emit("checking", null);
            run();
        },
        stop() {
            active = false;
            generation++;
            pending = false;
            cancelTimer();
            for (const resolve of [...waiting, ...probing]) resolve(undefined);
            waiting = [];
            probing = [];
        },
        refresh() {
            if (!active) return Promise.resolve(undefined);
            return new Promise((resolve) => {
                waiting.push(resolve);
                run();
            });
        },
        resume() {
            if (!active) return;
            run();
        },
    };
}

export function describeHelperState(state, { need, brave, origin } = {}) {
    const video = need === "video";
    const braveTip = {
        tipTitle: "Đang dùng Brave? Cho phép trang này truy cập helper",
        tipBody: `Brave chặn mọi trang web kết nối tới chương trình trên máy, nên dù helper đã chạy trang vẫn báo không thấy. Gõ địa chỉ dưới đây vào thanh địa chỉ của Brave rồi Enter, thêm trang này (${origin}) vào danh sách được phép truy cập localhost. Xong quay lại đây, trang tự nhận ra, không cần tải lại.`,
    };
    switch (state) {
        case "checking":
            return { title: "Đang tìm helper trên máy…" };
        case "ready":
            return {
                title: "Helper đang chạy",
                subtitle: video
                    ? "ffmpeg: có · sẵn sàng tách video"
                    : "7-Zip: có · sẵn sàng giải nén",
            };
        case "missing":
            return {
                title: video
                    ? "Chưa chạy helper. Cần helper để tách video."
                    : "Chưa chạy helper. Cần helper để giải nén .rar/.7z.",
                steps: [
                    "Mở PowerShell (nhấn phím Windows, gõ PowerShell, Enter).",
                    "Dán lệnh dưới đây rồi Enter.",
                    "Giữ cửa sổ PowerShell mở. Trang này tự nhận ra, không cần làm gì thêm.",
                ],
                waiting: "Đang chờ helper… tự kiểm tra lại mỗi 2 giây",
                ...(brave
                    ? braveTip
                    : {
                          tipTitle: "Đã chạy lệnh mà vẫn không thấy?",
                          tipBody:
                              'Chrome có thể chặn trang kết nối tới helper trên máy. Bấm biểu tượng ổ khóa cạnh địa chỉ trang, chọn Cài đặt trang web, rồi cho phép "Mạng cục bộ". Nếu cửa sổ PowerShell báo thiếu Node.js, cài Node.js 20 trở lên từ nodejs.org rồi chạy lại lệnh.',
                      }),
            };
        case "outdated":
            return {
                title: "Helper trên máy đã cũ. Chạy lại lệnh để cập nhật.",
                subtitle:
                    "Dán vào PowerShell mới. Lệnh tự thay bản cũ đang chạy.",
            };
        case "no_extractor":
            return {
                title: video
                    ? "Helper đang chạy nhưng máy chưa có ffmpeg"
                    : "Helper đang chạy nhưng máy chưa có 7-Zip",
                subtitle: video
                    ? "Cần ffmpeg để tách video. Cài xong không cần chạy lại helper."
                    : "Cần 7-Zip để mở .rar/.7z. Cài xong không cần chạy lại helper.",
            };
        case "lost":
            return {
                title: "Mất kết nối với helper giữa chừng",
                subtitle:
                    'Có thể cửa sổ PowerShell đã bị đóng. File đã tải lên một phần sẽ được dọn. Chạy lại lệnh bên dưới, khi thấy "Helper đang chạy" thì bấm Giải nén lại.',
                ...(brave ? braveTip : {}),
            };
        default:
            return {};
    }
}
