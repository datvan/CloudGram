import { spawn, execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile, rm, open } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { nightWindow } from "../src/services/duplicateSchedule.js";
import { createNightReporter } from "./night-kanzo.mjs";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const home = join(
    process.env.LOCALAPPDATA ?? root,
    "CloudGramNightScanner",
);
const env = parseEnv(
    await readFile(join(root, ".env"), "utf8").catch(() => ""),
);
const siteHost = process.env.SITE_HOST ?? env.SITE_HOST;
const origin = siteHost ? `https://${siteHost}` : undefined;
const taskName = "CloudGram Night Scanner";
const script = fileURLToPath(import.meta.url);

export async function connectCdp(url) {
    const socket = new WebSocket(url);
    await new Promise((done, fail) => {
        socket.addEventListener("open", done, { once: true });
        socket.addEventListener("error", fail, { once: true });
    });
    let sequence = 0;
    const pending = new Map();
    socket.addEventListener("message", ({ data }) => {
        const value = JSON.parse(data);
        const request = pending.get(value.id);
        if (!request) return;
        pending.delete(value.id);
        clearTimeout(request.timer);
        if (value.error) request.reject(new Error(value.error.message));
        else request.resolve(value.result);
    });
    socket.addEventListener("close", () => {
        for (const request of pending.values()) {
            clearTimeout(request.timer);
            request.reject(new Error("chrome_closed"));
        }
        pending.clear();
    });
    return {
        send(method, params = {}, sessionId) {
            return new Promise((resolve, reject) => {
                const id = ++sequence;
                const timer = setTimeout(() => {
                    pending.delete(id);
                    reject(new Error(`cdp_timeout: ${method}`));
                }, 15_000);
                pending.set(id, { resolve, reject, timer });
                socket.send(
                    JSON.stringify({
                        id,
                        method,
                        params,
                        ...(sessionId ? { sessionId } : {}),
                    }),
                );
            });
        },
        close: () => socket.close(),
    };
}

async function launch(headless, directory = home, url = origin) {
    const profile = join(directory, "profile");
    await mkdir(profile, { recursive: true });
    const chrome = [
        process.env.CLOUDGRAM_CHROME,
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
        "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    ].find((path) => path && existsSync(path));
    if (!chrome) throw new Error("chrome_not_found");
    await rm(join(profile, "DevToolsActivePort"), { force: true });
    const child = spawn(
        chrome,
        [
            `--user-data-dir=${profile}`,
            "--remote-debugging-port=0",
            "--remote-debugging-address=127.0.0.1",
            "--no-first-run",
            "--window-size=1365,900",
            "--no-default-browser-check",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            ...(headless ? ["--headless=new"] : []),
            url,
        ],
        { stdio: "ignore", windowsHide: headless },
    );
    let spawnError;
    child.on("error", (error) => {
        spawnError = error;
    });
    let port;
    for (let i = 0; i < 100; i++) {
        if (spawnError) throw spawnError;
        if (child.exitCode !== null) throw new Error("chrome_launch_failed");
        try {
            port = Number(
                (
                    await readFile(join(profile, "DevToolsActivePort"), "utf8")
                ).split("\n")[0],
            );
            if (port) break;
        } catch {
            /* Chrome has not published its endpoint yet. */
        }
        await sleep(100);
    }
    if (!port) {
        child.kill();
        throw new Error("chrome_start_timeout");
    }
    const version = await (
        await fetch(`http://127.0.0.1:${port}/json/version`)
    ).json();
    const cdp = await connectCdp(version.webSocketDebuggerUrl);
    const targets = await cdp.send("Target.getTargets");
    const target = targets.targetInfos.find((target) => target.type === "page");
    const { sessionId } = await cdp.send("Target.attachToTarget", {
        targetId: target.targetId,
        flatten: true,
    });
    const evaluate = async (expression) => {
        const result = await cdp.send(
            "Runtime.evaluate",
            { expression, returnByValue: true, awaitPromise: true },
            sessionId,
        );
        if (result.exceptionDetails)
            throw new Error(result.exceptionDetails.text);
        return result.result.value;
    };
    return {
        cdp,
        evaluate,
        child,
        async close() {
            await cdp.send("Browser.close").catch(() => child.kill());
            cdp.close();
        },
    };
}

async function status(value, directory = home) {
    await writeFile(
        join(directory, "status.json"),
        JSON.stringify({ time: new Date().toISOString(), ...value }, null, 2),
    );
}

export async function runBrowser({
    setup = false,
    directory = home,
    url = origin,
    test = false,
} = {}) {
    await mkdir(directory, { recursive: true });
    if (!url) throw new Error("SITE_HOST_missing_in_env");
    let lock;
    try {
        lock = await open(join(directory, "running.lock"), "wx");
    } catch (error) {
        if (error.code === "EEXIST")
            throw new Error("scanner_already_running_or_stale_lock");
        throw error;
    }
    let browser;
    const reporter = createNightReporter({ directory });
    let report;
    let latest;
    let failure;
    let stopping = false;
    const stop = () => {
        stopping = true;
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try {
        await rm(join(directory, "stop.request"), { force: true });
        if (!setup && !test) await reporter.flush();
        if (!setup && !test && !nightWindow(Date.now()).active) {
            await status({ state: "outside_window" }, directory);
            return;
        }
        if (!setup && !test) report = await reporter.start();
        browser = await launch(!setup, directory, url);
        const testDeadline = Date.now() + 15_000;
        await status(
            { state: setup ? "setup_login_required" : "starting" },
            directory,
        );
        if (setup) {
            console.log(
                "Đăng nhập đúng tài khoản, chọn Ghi nhớ đăng nhập. Sau khi thấy Drive, đóng cửa sổ Chrome này để kết thúc thiết lập. Không bấm giành kết nối nếu tài khoản đang mở ở nơi khác.",
            );
            while (!stopping && browser.child.exitCode === null) {
                if (existsSync(join(directory, "stop.request"))) break;
                try {
                    const text = await browser.evaluate(
                        "document.body.innerText",
                    );
                    if (
                        text.includes("Drive của tôi") &&
                        text.includes("Tìm file trùng")
                    )
                        await status(
                            {
                                state: "setup_ready",
                                note: "Remember login must be enabled; close this window before the nightly run.",
                            },
                            directory,
                        );
                } catch {
                    if (browser.child.exitCode !== null) break;
                }
                await sleep(1000);
            }
            return;
        }
        while (!stopping && (test || nightWindow(Date.now()).active)) {
            if (existsSync(join(directory, "stop.request"))) break;
            if (test && Date.now() > testDeadline)
                throw new Error("smoke_timeout");
            const value = await browser.evaluate(`(() => {
                const button = [...document.querySelectorAll('button,[role=button]')].find(b => b.textContent.trim() === 'Tìm file trùng');
                const dialog = [...document.querySelectorAll('[role=dialog]')].find(element => element.getClientRects().length);
                if (!dialog && button) { button.click(); return {state:'opening'}; }
                if (dialog) {
                    const label = [...dialog.querySelectorAll('label')].find(l => l.textContent.includes('Tự quét toàn thư viện'));
                    const checkbox = label?.querySelector('input[type=checkbox]');
                    if (checkbox && !checkbox.checked) checkbox.click();
                    const summary = dialog.innerText.split(String.fromCharCode(10)).filter(line => line.startsWith('Đang quét đêm:') || line.startsWith('Lần quét:'));
                    return {state:'scheduled',summary};
                }
                return {state:'waiting_for_login_or_lease'};
            })()`);
            await status(value, directory);
            latest = value;
            if (test && value.state === "scheduled") return value;
            await sleep(5000);
            if (test && browser.child.exitCode !== null)
                throw new Error("chrome_closed");
        }
        // Disabling through the real control aborts and flushes the scheduler's work.
        await browser
            .evaluate(
                `(() => { const label=[...document.querySelectorAll('label')].find(l=>l.textContent.includes('Tự quét toàn thư viện'));const input=label?.querySelector('input');if(input?.checked) input.click(); })()`,
            )
            .catch(() => {});
        await sleep(10_000);
        await status(
            { state: "stopped", reason: "window_ended_or_stop_requested" },
            directory,
        );
    } catch (error) {
        failure = error;
        throw error;
    } finally {
        if (report)
            await reporter
                .finish(report, {
                    state: failure ? "error" : "stopped",
                    reason:
                        failure?.message ??
                        "Đã dừng do hết khung giờ hoặc yêu cầu dừng; chưa xác nhận toàn thư viện đã quét xong.",
                    summary: latest?.summary ?? [],
                })
                .catch((error) =>
                    console.error(`Kanzo report failed: ${error.message}`),
                );
        await browser?.close();
        await lock.close();
        await rm(join(directory, "running.lock"), { force: true });
        process.removeListener("SIGINT", stop);
        process.removeListener("SIGTERM", stop);
    }
}

export function taskXml() {
    const escape = (value) =>
        value
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll('"', "&quot;");
    const user = execFileSync("whoami", [], { encoding: "utf8" }).trim();
    return `<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Triggers><CalendarTrigger><StartBoundary>2026-01-01T01:00:00+07:00</StartBoundary><Enabled>true</Enabled><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger><LogonTrigger><Enabled>true</Enabled><UserId>${escape(
        user,
    )}</UserId></LogonTrigger></Triggers><Principals><Principal id="Author"><UserId>${escape(
        user,
    )}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><StartWhenAvailable>true</StartWhenAvailable><ExecutionTimeLimit>PT8H</ExecutionTimeLimit></Settings><Actions Context="Author"><Exec><Command>${escape(
        join(process.env.SystemRoot, "System32", "conhost.exe"),
    )}</Command><Arguments>--headless &quot;${escape(
        process.execPath,
    )}&quot; &quot;${escape(
        script,
    )}&quot; run</Arguments><WorkingDirectory>${escape(
        root,
    )}</WorkingDirectory></Exec></Actions></Task>`;
}

async function main(command) {
    await mkdir(home, { recursive: true });
    if (command === "setup" || command === "run")
        return runBrowser({ setup: command === "setup" });
    if (command === "status") {
        console.log(
            await readFile(join(home, "status.json"), "utf8").catch(
                () => "Chưa chạy hoặc thiết lập.",
            ),
        );
        return;
    }
    if (command === "install") {
        const xml = join(home, "task.xml");
        await writeFile(xml, Buffer.from("\ufeff" + taskXml(), "utf16le"));
        execFileSync(
            "schtasks.exe",
            ["/Create", "/TN", taskName, "/XML", xml, "/F"],
            { stdio: "inherit" },
        );
        console.log(
            "Đã cài lịch 01:00–08:00 giờ Việt Nam. Chạy setup để đăng nhập profile riêng.",
        );
        return;
    }
    if (command === "stop") {
        await writeFile(join(home, "stop.request"), "stop");
        return;
    }
    if (command === "uninstall") {
        execFileSync("schtasks.exe", ["/Delete", "/TN", taskName, "/F"], {
            stdio: "inherit",
        });
        return;
    }
    throw new Error(
        "Usage: node scripts/night-scanner.mjs setup|run|stop|status|install|uninstall",
    );
}
if (process.argv[1] && resolve(process.argv[1]) === script)
    main(process.argv[2]).catch(async (error) => {
        await mkdir(home, { recursive: true });
        await status({ state: "error", message: error.message });
        console.error(error.message);
        process.exitCode = 1;
    });
