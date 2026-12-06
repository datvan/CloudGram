import { mkdir, readFile, writeFile, rename, readdir } from "node:fs/promises";
import { join } from "node:path";
import { nightWindow } from "../src/services/duplicateSchedule.js";

export function createNightReporter({
    directory,
    base = "http://127.0.0.1:4242",
    request = fetch,
    now = Date.now,
}) {
    const folder = join(directory, "reports");
    const time = () =>
        new Date(now()).toLocaleString("vi-VN", {
            timeZone: "Asia/Ho_Chi_Minh",
            hour12: false,
        });
    async function api(method, path, body) {
        const response = await request(`${base}/api${path}`, {
            method,
            headers: { "Content-Type": "application/json" },
            ...(body ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw new Error(`kanzo_http_${response.status}`);
        return response.json();
    }
    async function save(record) {
        await mkdir(folder, { recursive: true });
        const path = join(folder, `${record.day}.json`);
        await writeFile(`${path}.tmp`, JSON.stringify(record, null, 2));
        await rename(`${path}.tmp`, path);
    }
    async function sync(record) {
        if (!record.taskId) {
            const board = await api("GET", "/board?project=cg");
            const existing = board.tasks?.find(
                (task) => task.title === record.title,
            );
            const created =
                existing ??
                (await api("POST", "/tasks", {
                    project: "cg",
                    title: record.title,
                }));
            record.taskId = created.id ?? created.task?.id;
            if (!record.taskId) throw new Error("kanzo_missing_task_id");
            await save(record);
        }
        const description = [
            `Ca quét nền CloudGram ngày ${record.day}, 01:00–08:00 giờ Việt Nam.`,
            `Bắt đầu: ${record.started}. Cập nhật: ${record.updated}.`,
            `Trạng thái: ${record.state}.`,
            `Lý do dừng/lỗi: ${record.reason ?? "Chưa dừng"}.`,
            `Tiến độ quan sát gần nhất: ${
                (record.summary ?? []).join("; ") ||
                "Chưa có số liệu quét; không khẳng định đã hoàn tất."
            }`,
            "Chỉ kiểm tra trùng và lưu hash; không tự xoá file. Không lưu tên file, nội dung hoặc thông tin đăng nhập trên thẻ.",
            "Nếu máy tắt đột ngột, thẻ có thể còn doing cho tới lần khởi động tiếp theo.",
        ].join("\n\n");
        await api("PATCH", `/tasks/${record.taskId}`, {
            description,
            status: record.finished ? "review" : "doing",
        });
        record.pending = false;
        await save(record);
    }
    return {
        async flush() {
            await mkdir(folder, { recursive: true });
            for (const name of await readdir(folder)) {
                if (!name.endsWith(".json")) continue;
                const record = JSON.parse(
                    await readFile(join(folder, name), "utf8"),
                );
                if (!record.finished && record.day !== nightWindow(now()).day) {
                    Object.assign(record, {
                        finished: true,
                        pending: true,
                        state: "interrupted",
                        reason: "Lần chạy trước kết thúc không ghi nhận được; không xác nhận quét xong.",
                        updated: time(),
                    });
                    await save(record);
                }
                if (record.pending) await sync(record);
            }
        },
        async start() {
            const day = nightWindow(now()).day;
            let record;
            try {
                record = JSON.parse(
                    await readFile(join(folder, `${day}.json`), "utf8"),
                );
            } catch (error) {
                if (error.code !== "ENOENT") throw error;
            }
            record ??= {
                day,
                title: `Quét file trùng ban đêm — ${day}`,
                started: time(),
            };
            Object.assign(record, {
                state: "starting",
                updated: time(),
                finished: false,
                pending: true,
            });
            await save(record);
            // The task must exist before a nightly scan may start.
            await sync(record);
            return record;
        },
        async finish(record, value) {
            Object.assign(record, value, {
                updated: time(),
                finished: true,
                pending: true,
            });
            await save(record);
            try {
                await sync(record);
            } catch (error) {
                console.error(`Kanzo update queued: ${error.message}`);
            }
        },
    };
}
