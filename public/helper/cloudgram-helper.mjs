#!/usr/bin/env node
// CloudGram helper, two jobs for the CloudGram page:
//  - cuts a video that is too big for Telegram into pieces with the ffmpeg on
//    this computer, and hands the pieces back;
//  - opens a video in PotPlayer, VLC or mpv: it serves a local address the
//    player reads (with Range, so seeking works) and asks the page, which has
//    the Telegram session, for each piece of bytes the player wants.
//
//   node cloudgram-helper.mjs
//
// Needs Node 20+ and ffmpeg (+ ffprobe) on PATH. Nothing is installed and
// nothing leaves this computer: it listens on 127.0.0.1 only, answers only the
// CloudGram page, and the pieces never go anywhere but back to that page.
// Pieces are cut by copying the streams (no re-encoding, no quality loss),
// so neither CPU nor GPU encoding is involved. Stop it with Ctrl+C.
import http from "node:http";
import { StringDecoder } from "node:string_decoder";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { spawn, spawnSync, execFile } from "node:child_process";

const BUILD = crypto.createHash("sha256").update(fs.readFileSync(fileURLToPath(import.meta.url))).digest("hex");
const PORT = Number(process.env.CLOUDGRAM_HELPER_PORT) || 47633;
// Test overrides, read once at startup: CLOUDGRAM_HELPER_PORT and
// CLOUDGRAM_HELPER_IDLE_MS (a positive integer in milliseconds).
const idleValue = process.env.CLOUDGRAM_HELPER_IDLE_MS ?? "";
const IDLE_EXIT_MS =
    /^\d+$/.test(idleValue) &&
    Number.isSafeInteger(Number(idleValue)) &&
    Number(idleValue) > 0
        ? Number(idleValue)
        : 600000;
// the page that may talk to this program; add more with CLOUDGRAM_ORIGINS=a,b
const ORIGINS = new Set([
    "__CLOUDGRAM_ORIGIN__",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    ...(process.env.CLOUDGRAM_ORIGINS?.split(",").filter(Boolean) ?? []),
]);
const FFMPEG = process.env.FFMPEG || "ffmpeg";
const FFPROBE = process.env.FFPROBE || "ffprobe";
const ROOT = path.join(os.tmpdir(), "cloudgram-helper");
const STALE_MS = 6 * 3600 * 1000;
const TRIES = 3;
// the players the page may ask for, by name only: it never sends a path, so a
// flaw in the page cannot make this program run something else. A path can be
// set here, by whoever starts the program, with these variables.
const PLAYERS = {
    potplayer: "CLOUDGRAM_POTPLAYER",
    vlc: "CLOUDGRAM_VLC",
    mpv: "CLOUDGRAM_MPV",
};
// bytes asked of the page at a time; it answers at most two 1 MB parts
const CHUNK = 2 * 1024 * 1024;
// the page polls at least this often while a video is open; one gone silent
// for SILENT_MS is closed
const POLL_MS = 25000;
const SILENT_MS = 90000;
// a video no player has read from for this long is closed, so the page stops
// polling for one nobody is watching
const IDLE_MS = 30 * 60000;
const ASK_MS = 60000;
const MAX_SESSIONS = 8;

/** id -> { dir, state: uploading|splitting|done|error, parts: [bytes], error } */
const jobs = new Map();
const convertJobs = new Map();
const splitTasks = new Set();
const splitChildren = new Set();
const idleObservers = new Set();
const notifyIdle = () => {
    for (const notify of idleObservers) notify();
};

const has = (bin) =>
    spawnSync(bin, ["-version"], { stdio: "ignore", windowsHide: true })
        .status === 0;
const busy = () =>
    [...jobs.values()].some(
        (j) => j.state === "uploading" || j.state === "splitting",
    );
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });
const partFile = (dir, n) =>
    path.join(dir, `part${String(n).padStart(3, "0")}.mp4`);

const onPath = (bin) => {
    const found = spawnSync(
        process.platform === "win32" ? "where" : "which",
        [bin],
        { encoding: "utf8", windowsHide: true },
    );
    return found.status === 0 ? found.stdout.split(/\r?\n/)[0].trim() : "";
};

/** player name -> program path, for the players this computer has. */
function findPlayers() {
    const programs = [
        process.env.ProgramFiles,
        process.env["ProgramFiles(x86)"],
    ].filter(Boolean);
    const candidates = { potplayer: [], vlc: [], mpv: [] };
    if (process.platform === "win32") {
        // PotPlayer registers potplayer: with the path of its own program
        const reg = spawnSync(
            "reg",
            ["query", "HKCR\\potplayer\\shell\\open\\command", "/ve"],
            { encoding: "utf8", windowsHide: true },
        );
        const registered = /REG_SZ\s+"?([^"]+?\.exe)/i.exec(
            reg.stdout ?? "",
        )?.[1];
        if (registered) candidates.potplayer.push(registered);
        for (const dir of programs) {
            candidates.potplayer.push(
                path.join(dir, "DAUM", "PotPlayer", "PotPlayerMini64.exe"),
                path.join(dir, "DAUM", "PotPlayer", "PotPlayerMini.exe"),
            );
            candidates.vlc.push(path.join(dir, "VideoLAN", "VLC", "vlc.exe"));
        }
    } else if (process.platform === "darwin") {
        candidates.vlc.push("/Applications/VLC.app/Contents/MacOS/VLC");
    }
    const found = {};
    for (const [name, variable] of Object.entries(PLAYERS)) {
        const exe = [process.env[variable], ...candidates[name]].find(
            (file) => file && fs.existsSync(file),
        );
        // PotPlayer is Windows only and found above; the others may be on PATH
        const installed = exe || (name === "potplayer" ? "" : onPath(name));
        if (installed) found[name] = installed;
    }
    return found;
}
let playersAt = 0;
let playersKnown = {};
const players = () => {
    if (Date.now() - playersAt > 10000) {
        playersKnown = findPlayers();
        playersAt = Date.now();
    }
    return playersKnown;
};

/** token -> an open video: the bytes come from the page, see ask() */
const sessions = new Map();

function closeSession(token) {
    const session = sessions.get(token);
    if (!session) return;
    sessions.delete(token);
    notifyIdle();
    for (const res of session.waiters.splice(0)) {
        clearTimeout(res.timer);
        reply(res, 410, { error: "closed" });
    }
    for (const { reject } of session.pending.values())
        reject(new Error("closed"));
    session.pending.clear();
}

/** Hand queued requests to the page's waiting polls. */
function flush(session) {
    while (session.queue.length && session.waiters.length) {
        const res = session.waiters.shift();
        clearTimeout(res.timer);
        reply(res, 200, session.queue.shift());
    }
}

/** Bytes start..end of the video, as the page reads them from Telegram. */
function ask(session, start, end) {
    const id = String(session.next++);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            session.pending.delete(id);
            session.queue = session.queue.filter((r) => r.id !== id);
            reject(new Error("page did not answer"));
        }, ASK_MS);
        session.pending.set(id, {
            resolve: (bytes) => {
                clearTimeout(timer);
                resolve(bytes);
            },
            reject: (error) => {
                clearTimeout(timer);
                reject(error);
            },
        });
        session.queue.push({ id, start, end });
        flush(session);
    });
}

/** The player's request: the whole video, or a part of it with Range. */
async function play(req, res, session) {
    const total = session.size;
    let start = 0;
    let end = total - 1;
    let status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (m && (m[1] || m[2])) {
        if (m[1] === "") start = Math.max(0, total - Number(m[2]));
        else {
            start = Number(m[1]);
            if (m[2] !== "") end = Math.min(end, Number(m[2]));
        }
        status = 206;
        if (start > end || start >= total) {
            res.writeHead(416, { "Content-Range": `bytes */${total}` });
            return res.end();
        }
    }
    res.writeHead(status, {
        "Content-Type": session.type,
        "Accept-Ranges": "bytes",
        "Content-Length": end - start + 1,
        ...(status === 206
            ? { "Content-Range": `bytes ${start}-${end}/${total}` }
            : {}),
    });
    if (req.method === "HEAD") return res.end();
    let closed = false;
    session.playing += 1;
    res.on("close", () => {
        closed = true;
        session.playing -= 1;
        session.lastPlay = Date.now();
    });
    try {
        for (let at = start; at <= end && !closed; ) {
            const bytes = await ask(session, at, Math.min(end, at + CHUNK - 1));
            if (closed) return undefined;
            // never more than was asked, whatever the page sent
            const chunk = bytes.subarray(0, end - at + 1);
            if (!chunk.length) throw new Error("empty");
            if (!res.write(chunk))
                await new Promise((resolve) => res.once("drain", resolve));
            at += chunk.length;
        }
        res.end();
    } catch {
        // the page is gone or could not read: the player sees a cut stream
        res.destroy();
    }
    return undefined;
}

const readBody = (req, max) =>
    new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on("data", (c) => {
            size += c.length;
            if (size > max) {
                reject(new Error("too big"));
                req.destroy();
            } else chunks.push(c);
        });
        req.on("end", () => resolve(Buffer.concat(chunks)));
        req.on("error", reject);
    });

const safeName = (name) =>
    String(name ?? "")
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
        .slice(0, 200) || "video";

function startSessionSweep() {
    setInterval(() => {
        for (const [token, session] of sessions)
            if (
                Date.now() - session.seen > SILENT_MS ||
                (!session.playing && Date.now() - session.lastPlay > IDLE_MS)
            )
                closeSession(token);
    }, 30000).unref();
}

function sweep() {
    fs.mkdirSync(ROOT, { recursive: true });
    for (const name of fs.readdirSync(ROOT)) {
        const dir = path.join(ROOT, name);
        if (Date.now() - fs.statSync(dir).mtimeMs > STALE_MS) rm(dir);
    }
}

// Only fixed arguments and file names made here go to the programs below, and
// never through a shell, so nothing the page sends can become a command.
function run(bin, args, cwd) {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, args, {
            cwd,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
        });
        splitChildren.add(child);
        child.once("close", () => splitChildren.delete(child));
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
        child.on("error", reject);
        child.on("close", (code) =>
            code === 0
                ? resolve(out)
                : reject(new Error(err.trim() || `exit ${code}`)),
        );
    });
}

const listParts = (dir) => {
    const found = [];
    for (let n = 0; fs.existsSync(partFile(dir, n)); n++)
        found.push(fs.statSync(partFile(dir, n)).size);
    return found;
};

async function split(job, input, size, piece, limit) {
    try {
        const duration = Number(
            await run(
                FFPROBE,
                [
                    "-v",
                    "error",
                    "-show_entries",
                    "format=duration",
                    "-of",
                    "csv=p=0",
                    input,
                ],
                job.dir,
            ),
        );
        if (!(duration > 0)) throw new Error("Không đọc được thời lượng video");
        let seconds = Math.max(1, Math.floor((duration * piece) / size));
        for (let attempt = 1; ; attempt++) {
            await run(
                FFMPEG,
                [
                    "-hide_banner",
                    "-nostdin",
                    "-y",
                    "-i",
                    input,
                    "-map",
                    "0:v",
                    "-map",
                    "0:a?",
                    "-c",
                    "copy",
                    "-f",
                    "segment",
                    "-segment_time",
                    String(seconds),
                    "-reset_timestamps",
                    "1",
                    "-segment_format_options",
                    "movflags=+faststart",
                    "part%03d.mp4",
                ],
                job.dir,
            );
            const parts = listParts(job.dir);
            if (!parts.length) throw new Error("ffmpeg không tạo ra phần nào");
            if (parts.every((bytes) => bytes <= limit)) {
                job.parts = parts;
                break;
            }
            // cuts land on keyframes, so a piece can run over: cut shorter
            if (attempt >= TRIES || seconds === 1)
                throw new Error("Có phần vẫn lớn hơn giới hạn của Telegram");
            parts.forEach((_, n) => fs.rmSync(partFile(job.dir, n)));
            seconds = Math.max(1, Math.floor(seconds * 0.8));
        }
        // the original is not needed any more; saves the disk it took
        fs.rmSync(input, { force: true });
        job.state = "done";
    } catch (err) {
        job.state = "error";
        job.error = String(err.message ?? err);
        rm(job.dir);
    }
}

const CONVERT_EXTS = new Set(
    "avi wmv asf flv mpg mpeg vob 3gp 3g2 rm rmvb divx mts m2ts ts".split(" "),
);
const convertLimit = (name, fallback) => {
    const value = process.env[name];
    return value !== undefined &&
        /^\d+$/.test(value) &&
        Number.isSafeInteger(Number(value))
        ? Number(value)
        : fallback;
};
const CONVERT_MAX = convertLimit(
    "CLOUDGRAM_CONVERT_MAX_SOURCE_BYTES",
    8 * 1024 ** 3,
);
const CONVERT_RESERVE = convertLimit(
    "CLOUDGRAM_CONVERT_MIN_FREE_BYTES",
    1024 ** 3,
);
const CONVERT_TIMEOUT = convertLimit(
    "CLOUDGRAM_CONVERT_TIMEOUT_MS",
    2 * 3600 * 1000,
);
const CONVERT_READY_KEEP = convertLimit(
    "CLOUDGRAM_CONVERT_READY_KEEP_MS",
    30 * 60000,
);

const GPU_ENCODERS = ["h264_nvenc", "h264_amf", "h264_qsv"];
const CONVERT_SCALE = "scale=trunc(iw/2)*2:trunc(ih/2)*2";
let convertEncoderPromise;

export function parseH264Encoders(output) {
    const found = new Set();
    for (const line of output.split(/\r?\n/)) {
        const match = /^\s*V[A-Z.]{5}\s+(\S+)/.exec(line);
        if (match) found.add(match[1]);
    }
    return GPU_ENCODERS.filter((encoder) => found.has(encoder));
}

export function convertEncodeArgs(encoder) {
    if (encoder === "libx264")
        return ["-c:v", encoder, "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p"];
    if (encoder === "h264_nvenc")
        return ["-c:v", encoder, "-preset", "p4", "-rc", "vbr", "-cq", "23", "-b:v", "0", "-pix_fmt", "yuv420p"];
    if (encoder === "h264_amf")
        return ["-c:v", encoder, "-quality", "speed", "-rc", "vbr_peak", "-b:v", "6M", "-pix_fmt", "yuv420p"];
    if (encoder === "h264_qsv")
        return ["-c:v", encoder, "-preset", "veryfast", "-global_quality", "23", "-pix_fmt", "nv12"];
    return ["-c:v", encoder];
}

function probeEncoder(job, encoder) {
    return new Promise((resolve) => {
        const child = spawn(FFMPEG, [
            "-hide_banner", "-nostdin", "-f", "lavfi", "-i",
            "testsrc=duration=0.3:size=640x360:rate=10",
            "-vf", CONVERT_SCALE, ...convertEncodeArgs(encoder), "-f", "null", "-",
        ], { stdio: "ignore", windowsHide: true });
        job.child = child;
        splitChildren.add(child);
        const timer = setTimeout(() => killExtractor(child), 20000);
        child.once("error", () => {});
        child.once("close", (code) => {
            clearTimeout(timer);
            splitChildren.delete(child);
            if (job.child === child) job.child = null;
            resolve(code === 0);
        });
    });
}

function chooseConvertEncoder(job, stopped) {
    if (!convertEncoderPromise) {
        convertEncoderPromise = (async () => {
            const override = process.env.CLOUDGRAM_CONVERT_ENCODER || "auto";
            if (override === "cpu" || override === "libx264") return "libx264";
            if (!/^[a-z0-9_]+$/.test(override)) return "libx264";
            let candidates;
            if (override === "auto") {
                try {
                    candidates = parseH264Encoders(await convertProcess(job, FFMPEG, ["-hide_banner", "-encoders"]));
                } catch {
                    return "libx264";
                }
            } else candidates = [override];
            for (const encoder of candidates) {
                if (stopped()) break;
                if (await probeEncoder(job, encoder))
                    return GPU_ENCODERS.includes(encoder) ? encoder : "libx264";
            }
            return "libx264";
        })().finally(() => {
            if (stopped()) convertEncoderPromise = undefined;
        });
    }
    return convertEncoderPromise;
}

function convertProcess(job, bin, args, progress) {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, args, {
            cwd: job.dir,
            windowsHide: true,
            stdio: ["ignore", "pipe", "ignore"],
        });
        job.child = child;
        splitChildren.add(child);
        let output = "";
        child.stdout.on("data", (data) => {
            output += data.toString();
            if (progress) {
                const lines = output.split(/\r?\n/);
                output = lines.pop();
                for (const line of lines) {
                    const match = /^out_time_(?:us|ms)=(\d+)$/.exec(line);
                    if (match && job.duration > 0)
                        job.percent = Math.min(
                            99,
                            Math.floor(
                                (Number(match[1]) / 1000000 / job.duration) *
                                    100,
                            ),
                        );
                }
            }
        });
        child.once("error", reject);
        child.once("close", (code) => {
            splitChildren.delete(child);
            if (job.child === child) job.child = null;
            if (code === 0) resolve(output);
            else reject(new Error("process failed"));
        });
    });
}

async function convertVideo(job) {
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        if (job.child) killExtractor(job.child);
    }, CONVERT_TIMEOUT);
    try {
        const probe = JSON.parse(
            await convertProcess(job, FFPROBE, [
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type,codec_name:format=duration",
                "-of",
                "json",
                job.source,
            ]),
        );
        if (job.deleted || timedOut) throw new Error("stopped");
        const video = probe.streams?.find((s) => s.codec_type === "video");
        const audio = probe.streams?.find((s) => s.codec_type === "audio");
        if (!video) throw new Error("no video");
        job.duration = Number(probe.format?.duration) || 0;
        const args = [
            "-hide_banner",
            "-nostdin",
            "-y",
            "-i",
            job.source,
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
        ];
        job.encoder = video.codec_name === "h264"
            ? "copy"
            : await chooseConvertEncoder(job, () => job.deleted || timedOut);
        if (job.deleted || timedOut) throw new Error("stopped");
        const encode = async () => {
            const videoArgs = job.encoder === "copy"
                ? ["-c:v", "copy"]
                : [...convertEncodeArgs(job.encoder), "-vf", CONVERT_SCALE];
            const audioArgs = audio?.codec_name === "aac"
                ? ["-c:a", "copy"]
                : ["-c:a", "aac", "-b:a", "128k"];
            await convertProcess(job, FFMPEG, [
                ...args, ...videoArgs, ...audioArgs,
                "-movflags", "+faststart", "-progress", "pipe:1", "out.mp4",
            ], true);
        };
        try {
            await encode();
        } catch (error) {
            if (job.encoder === "copy" || job.encoder === "libx264" || job.deleted || timedOut)
                throw error;
            job.encoder = "libx264";
            job.percent = 0;
            fs.rmSync(path.join(job.dir, "out.mp4"), { force: true });
            await encode();
        }
        if (job.deleted || timedOut) throw new Error("stopped");
        fs.rmSync(path.join(job.dir, job.source), { force: true });
        job.percent = 100;
        job.lastAccess = job.now();
        job.state = "ready";
    } catch {
        if (!job.deleted) {
            job.state = "failed";
            job.error = { code: timedOut ? "timeout" : "convert_failed" };
            rm(job.dir);
        }
    } finally {
        clearTimeout(timer);
    }
}

async function removeConvertJob(job) {
    job.deleted = true;
    job.playToken = null;
    const streams = [...job.streams].map(({ stream, res }) => {
        const closed = stream.closed
            ? Promise.resolve()
            : new Promise((resolve) => stream.once("close", resolve));
        stream.destroy();
        res.destroy();
        return closed;
    });
    await Promise.all(streams);
    if (job.uploading) {
        job.request.destroy();
        await job.uploadDone;
    }
    if (job.child) killExtractor(job.child);
    if (job.task) await job.task;
    rm(job.dir);
}

function playConvert(req, res, token) {
    const candidate = Buffer.from(token);
    const job = Array.from(convertJobs.values()).find((entry) => {
        if (!entry.playToken) return false;
        const expected = Buffer.from(entry.playToken);
        return candidate.length === expected.length &&
            crypto.timingSafeEqual(candidate, expected);
    });
    if (!job || job.deleted || job.state !== "ready")
        return extractError(res, 404, "not_found");
    job.lastAccess = job.now();
    const file = path.join(job.dir, "out.mp4");
    let size;
    try {
        size = fs.statSync(file).size;
    } catch (error) {
        if (error.code === "ENOENT")
            return reply(res, 404, { error: { code: "not_found" } });
        throw error;
    }
    let start = 0;
    let end = size - 1;
    let status = 200;
    const headers = {
        "Accept-Ranges": "bytes",
        "Content-Type": "video/mp4",
        "Cache-Control": "no-store",
    };
    if (req.headers.range !== undefined) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
        if (match && (match[1] || match[2])) {
            if (!match[1]) start = Math.max(0, size - Number(match[2]));
            else {
                start = Number(match[1]);
                if (match[2]) end = Math.min(end, Number(match[2]));
            }
        }
        if (!match || (!match[1] && !match[2]) || start > end || start >= size) {
            res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` });
            return res.end();
        }
        status = 206;
        headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    }
    headers["Content-Length"] = Math.max(0, end - start + 1);
    res.writeHead(status, headers);
    if (req.method === "HEAD" || size === 0) return res.end();
    const stream = fs.createReadStream(file, { start, end });
    const active = { stream, res };
    job.streams.add(active);
    res.on("close", () => {
        job.streams.delete(active);
        stream.destroy();
    });
    stream.on("error", () => res.destroy());
    stream.pipe(res);
}

async function handleConvert(req, res, url, route, state) {
    if (req.method === "POST" && route.length === 2 && route[1] === "jobs") {
        let body;
        try {
            body = JSON.parse((await readBody(req, 4096)).toString());
        } catch {
            return extractError(res, 400, "input");
        }
        if (!CONVERT_EXTS.has(body?.ext))
            return extractError(res, 400, "unsupported_ext");
        if (
            !Number.isSafeInteger(body.size) ||
            body.size <= 0 ||
            body.size > Math.min(CONVERT_MAX, 8 * 1024 ** 3)
        )
            return extractError(res, 413, "too_large");
        if (
            [...convertJobs.values()].some((j) =>
                ["uploading", "converting"].includes(j.state),
            )
        )
            return extractError(res, 409, "helper_busy");
        if (!has(FFMPEG) || !has(FFPROBE))
            return extractError(res, 422, "no_ffmpeg");
        fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
        const disk = await state.deps.statfs(ROOT);
        if (
            Number(disk.bavail) * Number(disk.bsize) <
            2 * body.size + CONVERT_RESERVE
        )
            return extractError(res, 413, "disk_full");
        if (
            [...convertJobs.values()].some((j) =>
                ["uploading", "converting"].includes(j.state),
            )
        )
            return extractError(res, 409, "helper_busy");
        const id = crypto.randomBytes(16).toString("hex");
        const token = crypto.randomBytes(32).toString("hex");
        const dir = path.join(ROOT, `convert-${id}`);
        fs.mkdirSync(dir, { mode: 0o700 });
        const source = `source.${body.ext}`;
        fs.closeSync(fs.openSync(path.join(dir, source), "wx"));
        convertJobs.set(id, {
            dir,
            source,
            token: Buffer.from(token),
            playToken: crypto.randomBytes(32).toString("hex"),
            streams: new Set(),
            size: body.size,
            received: 0,
            state: "uploading",
            percent: 0,
            lastAccess: state.deps.now(),
            now: state.deps.now,
        });
        return reply(res, 201, { jobId: id, token, chunkSize: ARCHIVE_CHUNK });
    }
    if (route[1] !== "jobs" || !route[2])
        return extractError(res, 404, "not_found");
    const job = convertJobs.get(route[2]);
    if (!job) return extractError(res, 404, "not_found");
    const token = Buffer.from(req.headers["x-job-token"] || "");
    if (
        token.length !== job.token.length ||
        !crypto.timingSafeEqual(token, job.token)
    )
        return extractError(res, 403, "token");
    job.lastAccess = state.deps.now();
    if (req.method === "DELETE" && route.length === 3) {
        convertJobs.delete(route[2]);
        await removeConvertJob(job);
        res.writeHead(204);
        return res.end();
    }
    if (req.method === "GET" && route.length === 3)
        return reply(res, 200, {
            state: job.state,
            progress: { percent: job.percent },
            ...(job.encoder ? { encoder: job.encoder } : {}),
            ...(job.error ? { error: job.error } : {}),
            ...(job.state === "ready"
                ? { playUrl: `/convert/play/${job.playToken}/video.mp4` }
                : {}),
        });
    if (req.method === "POST" && route.length === 4 && route[3] === "run") {
        if (
            job.state !== "uploading" ||
            job.uploading ||
            job.received !== job.size
        )
            return extractError(res, 409, "incomplete");
        job.state = "converting";
        job.task = convertVideo(job);
        splitTasks.add(job.task);
        void job.task.finally(() => {
            splitTasks.delete(job.task);
            notifyIdle();
        });
        return reply(res, 202, { state: "converting" });
    }
    if (req.method !== "PUT" || route.length !== 4 || route[3] !== "source")
        return extractError(res, 404, "not_found");
    if (job.state !== "uploading")
        return extractError(res, 409, "already_run");
    const raw = url.searchParams.get("offset");
    if (
        raw === null ||
        !/^\d+$/.test(raw) ||
        !Number.isSafeInteger(Number(raw))
    )
        return extractError(res, 400, "offset");
    if (job.uploading || Number(raw) !== job.received)
        return reply(res, 409, { received: job.received });
    job.uploading = true;
    job.request = req;
    let finish;
    job.uploadDone = new Promise((resolve) => {
        finish = resolve;
    });
    let file;
    let length = 0;
    let tooLarge = false;
    try {
        file = await state.deps.open(path.join(job.dir, job.source), "r+");
        for await (const chunk of req) {
            length += chunk.length;
            if (length > ARCHIVE_CHUNK || job.received + length > job.size) {
                tooLarge = true;
                break;
            }
            let written = 0;
            while (written < chunk.length) {
                const result = await file.write(
                    chunk,
                    written,
                    chunk.length - written,
                    job.received + length - chunk.length + written,
                );
                written += result.bytesWritten;
            }
        }
        if (tooLarge || job.deleted) await file.truncate(job.received);
        else job.received += length;
    } catch (error) {
        if (file) await file.truncate(job.received);
        if (!job.deleted) {
            if (error.code === "ENOSPC")
                return reply(res, 413, { error: { code: "disk_full" } });
            throw error;
        }
    } finally {
        if (file) await file.close();
        job.uploading = false;
        finish();
    }
    if (job.deleted) return;
    if (tooLarge) return extractError(res, 413, "too_large");
    return reply(res, 200, { received: job.received });
}

// All DNS answers are checked and the checked address is passed directly to
// the socket. Literal addresses bypass lookup, so they are checked separately.
function publicAddress(address) {
    const family = net.isIP(address);
    if (family === 4) {
        const [a, b, c] = address.split(".").map(Number);
        return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
            (a === 100 && b >= 64 && b <= 127) ||
            (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
            (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
            (a === 203 && b === 0 && c === 113));
    }
    if (family !== 6 || address.includes(".") || address.includes("%")) return false;
    const parts = address.toLowerCase().split("::");
    if (parts.length > 2) return false;
    const left = parts[0] ? parts[0].split(":") : [];
    const right = parts[1] ? parts[1].split(":") : [];
    const words = [...left, ...Array(parts.length === 2 ? 8 - left.length - right.length : 0).fill("0"), ...right].map((x) => parseInt(x, 16));
    // Globally routed unicast only; excludes mapped, ULA, link-local and multicast.
    return words.length === 8 && (words[0] & 0xe000) === 0x2000 &&
        words[0] !== 0x2002 &&
        !(words[0] === 0x2001 && (words[1] === 0 || words[1] === 0xdb8));
}

function fetchFailure(code) {
    return Object.assign(new Error(code), { fetchCode: code });
}

function findBrowser() {
    const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean);
    const choices = [
        ["Google/Chrome/Application/chrome.exe", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"],
        ["Microsoft/Edge/Application/msedge.exe", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"],
        ["BraveSoftware/Brave-Browser/Application/brave.exe", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser", "/usr/bin/brave-browser", "/usr/bin/brave"],
    ];
    for (const [windows, ...others] of choices) {
        for (const candidate of [...roots.map((root) => path.join(root, windows)), ...others]) {
            if (fs.existsSync(candidate)) return candidate;
        }
    }
    return null;
}

let browserQueue = Promise.resolve();
const browserChildren = new Set();
process.once("exit", () => {
    for (const child of browserChildren) child.kill();
});

export function browserCapture(options, deps = {}) {
    const { pageUrl, signal } = options;
    if (typeof pageUrl !== "string" || !/^https:\/\/gofile\.io\/d\/[A-Za-z0-9-]{4,64}$/.test(pageUrl)) {
        return Promise.reject(fetchFailure("bad_url"));
    }
    const task = browserQueue.then(() => captureBrowser(options, deps));
    browserQueue = task.catch(() => {});
    return task;
}

async function captureBrowser({ pageUrl, responsePrefix, signal, timeoutMs = 45000 }, deps) {
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    const browser = await (deps.findBrowser || findBrowser)();
    if (!browser) throw fetchFailure("browser_missing");
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");

    let child;
    try {
        child = (deps.spawn || spawn)(browser, [
            "--headless=new", "--remote-debugging-pipe",
            `--user-data-dir=${deps.profileDir || path.join(process.env.LOCALAPPDATA || os.homedir(), "CloudGramHelper", "browser")}`,
            "--no-first-run", "--no-default-browser-check", "about:blank",
        ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], shell: false, windowsHide: true });
    } catch {
        throw fetchFailure("browser_failed");
    }
    browserChildren.add(child);
    let exited = false;
    let finished = false;
    let timer;
    let abort;
    let fail;
    const pending = new Map();
    let nextId = 0;
    let buffer = "";
    const decoder = new StringDecoder("utf8");
    let sessionId;
    let selected;
    let capturing = false;
    const methods = new Map();
    const closed = new Promise((resolve) => {
        child.once("exit", () => {
            exited = true;
            resolve();
            if (!finished) fail(fetchFailure("browser_failed"));
        });
    });
    const result = new Promise((resolve, reject) => {
        fail = reject;
        const send = (method, params = {}, session) => new Promise((ok, bad) => {
            const id = ++nextId;
            pending.set(id, { ok, bad });
            try {
                child.stdio[3].write(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }) + "\0");
            } catch {
                pending.delete(id);
                bad(fetchFailure("browser_failed"));
            }
        });
        child.once("error", () => fail(fetchFailure("browser_failed")));
        child.stdio[3].on("error", () => fail(fetchFailure("browser_failed")));
        child.stdio[4].on("error", () => fail(fetchFailure("browser_failed")));
        child.stdio[4].on("data", (chunk) => {
            buffer += decoder.write(chunk);
            let end;
            while ((end = buffer.indexOf("\0")) !== -1) {
                const frame = buffer.slice(0, end);
                buffer = buffer.slice(end + 1);
                let message;
                try { message = JSON.parse(frame); } catch { fail(fetchFailure("browser_failed")); return; }
                if (message.id) {
                    const request = pending.get(message.id);
                    if (request) {
                        pending.delete(message.id);
                        if (message.error) request.bad(fetchFailure("browser_failed"));
                        else request.ok(message.result || {});
                    }
                } else if (message.sessionId === sessionId && message.method === "Network.requestWillBeSent") {
                    methods.set(message.params.requestId, message.params.request.method);
                } else if (message.sessionId === sessionId && message.method === "Network.responseReceived") {
                    const { requestId, response } = message.params;
                    if (!capturing && methods.get(requestId) === "GET" && response.url.startsWith(responsePrefix)) {
                        capturing = true;
                        selected = { requestId, status: response.status };
                    }
                } else if (message.sessionId === sessionId && message.method === "Network.loadingFinished" && selected?.requestId === message.params.requestId) {
                    const captured = selected;
                    selected = null;
                    Promise.all([
                        send("Network.getResponseBody", { requestId: captured.requestId }, sessionId),
                    ]).then(async ([body]) => {
                        const cookies = await send("Network.getCookies", { urls: ["https://gofile.io/", "https://api.gofile.io/"] }, sessionId);
                        resolve({ status: captured.status, body: body.base64Encoded ? Buffer.from(body.body, "base64").toString("utf8") : body.body, cookies: cookies.cookies.map(({ name, value, domain }) => ({ name, value, domain })) });
                    }).catch(fail);
                }
            }
        });
        timer = setTimeout(() => fail(fetchFailure("browser_timeout")), timeoutMs);
        abort = () => fail(signal.reason ?? new DOMException("Aborted", "AbortError"));
        signal?.addEventListener("abort", abort, { once: true });
        (async () => {
            const target = await send("Target.createTarget", { url: "about:blank" });
            const attached = await send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
            sessionId = attached.sessionId;
            await send("Network.enable", {}, sessionId);
            await send("Page.navigate", { url: pageUrl }, sessionId);
        })().catch(fail);
    });
    try {
        return await result;
    } finally {
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (!exited) {
            try { child.stdio[3].write(JSON.stringify({ id: ++nextId, method: "Browser.close", params: {} }) + "\0"); } catch {}
            let killTimer;
            await Promise.race([closed, new Promise((resolve) => {
                killTimer = setTimeout(() => { child.kill(); resolve(); }, 3000);
            })]);
            clearTimeout(killTimer);
        }
        browserChildren.delete(child);
    }
}

function checkedUrl(value) {
    let url;
    try { url = new URL(value); } catch { throw fetchFailure("bad_url"); }
    if (url.protocol !== "https:" || url.username || url.password)
        throw fetchFailure("bad_url");
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(hostname) && !publicAddress(hostname))
        throw fetchFailure("blocked_address");
    return url;
}

function fetchLookup(lookup) {
    return (hostname, options, callback) => {
        lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
            if (err) return callback(err);
            if (!addresses.length || addresses.some((entry) => !publicAddress(entry.address)))
                return callback(fetchFailure("blocked_address"));
            const matching = options.family
                ? addresses.filter((entry) => entry.family === options.family)
                : addresses;
            if (!matching.length) return callback(fetchFailure("upstream"));
            if (options.all) return callback(null, matching);
            callback(null, matching[0].address, matching[0].family);
        });
    };
}

async function upstreamRequest(value, options, state, signal) {
    let url = checkedUrl(value);
    for (let redirects = 0; ; redirects++) {
        const response = await new Promise((resolve, reject) => {
            const request = state.deps.fetchRequest(url, {
                method: options.method || "GET",
                headers: options.headers,
                lookup: fetchLookup(state.deps.fetchLookup),
                agent: false,
                signal,
            }, resolve);
            request.setTimeout(60000, () => request.destroy(fetchFailure("upstream")));
            request.on("error", reject);
            request.end(options.body);
        });
        if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
            let next;
            try { next = checkedUrl(new URL(response.headers.location, url).href); }
            catch (err) { response.destroy(); throw err.fetchCode === "blocked_address" ? err : fetchFailure("upstream"); }
            if (options.gofile && next.hostname === "gofile.io" && /^\/d\//.test(next.pathname))
                return { response, url, expired: true };
            response.destroy();
            if (redirects >= 5) throw fetchFailure("upstream");
            url = next;
            if (options.headers?.Cookie && !(url.hostname === "gofile.io" || url.hostname.endsWith(".gofile.io"))) {
                const { Cookie, ...headers } = options.headers;
                options = { ...options, headers };
            }
            if ([301, 302, 303].includes(response.statusCode) && options.method === "POST")
                options = { method: "GET", headers: { "User-Agent": FETCH_UA } };
            continue;
        }
        return { response, url };
    }
}

const FETCH_UA = "Mozilla/5.0 (compatible; CloudGram Helper)";
const fetchResolvers = [{
    match: (url) => url.hostname === "filester.me" && /^\/d\/[^/]+\/?$/.test(url.pathname),
    async resolve(url, state, signal) {
        const slug = decodeURIComponent(url.pathname.split("/")[2]);
        const body = JSON.stringify({ file_slug: slug });
        const { response } = await upstreamRequest("https://filester.me/v2/api/public/download", {
            method: "POST", body,
            headers: { "User-Agent": FETCH_UA, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
        }, state, signal);
        if (response.statusCode === 404) { response.destroy(); throw fetchFailure("not_found"); }
        if (response.statusCode !== 200) { response.destroy(); throw fetchFailure("upstream"); }
        let text = "";
        for await (const chunk of response) {
            text += chunk;
            if (text.length > 1024 * 1024) { response.destroy(); throw fetchFailure("upstream"); }
        }
        let data;
        try { data = JSON.parse(text); } catch { throw fetchFailure("upstream"); }
        if (!data.success || !data.file || !data.token || !data.name) throw fetchFailure("upstream");
        const server = checkedUrl(data.server || "https://cn1.filester.me");
        const link = new URL(`/v2/${data.file}`, server);
        link.searchParams.set("token", data.token);
        link.searchParams.set("download", "true");
        link.searchParams.set("n", data.name);
        return { url: checkedUrl(link.href).href, name: data.name,
            expires: state.deps.now() + (Number(data.expires_in) > 0 ? Number(data.expires_in) * 1000 : 1800000) };
    },
}, {
    match: (url) => url.hostname === "gofile.io" && /^\/d\/[A-Za-z0-9-]{4,64}\/?$/.test(url.pathname),
    async resolve(url, state, signal, previous) {
        let capture = await gofileCapture(url, state, signal, previous);
        const child = url.hash ? decodeURIComponent(url.hash.slice(1)) : null;
        const select = () => child ? capture.files.find((file) => file.id === child) :
            capture.files.length === 1 ? capture.files[0] : null;
        let file = select();
        if (((child && !file) || (file && (file.isFrozen || file.overloaded || !file.link))) &&
            state.deps.now() - capture.time >= 60000) {
            capture = await gofileCapture(url, state, signal, capture);
            file = select();
        }
        if (!file) throw fetchFailure(child ? "not_found" : "folder_unsupported");
        if (file.isFrozen || file.overloaded || !file.link) throw fetchFailure("file_unavailable");
        let link;
        try { link = checkedUrl(file.link); } catch { throw fetchFailure("upstream"); }
        if (!link.hostname.endsWith(".gofile.io")) throw fetchFailure("upstream");
        return { url: link.href, name: file.name, cookie: capture.cookie, gofile: true, capture, expires: Infinity };
    },
}, {
    match: () => true,
    async resolve(url) { return { url: url.href, expires: Infinity }; },
}];
 
async function gofileCapture(url, state, signal, previous) {
        const id = url.pathname.split("/")[2];
        const pageUrl = `https://gofile.io/d/${id}`;
        const cached = state.gofilePages.get(pageUrl);
        if (cached && (!previous || cached !== previous)) return cached;
        const last = state.gofileCaptures.get(pageUrl);
        if (last !== undefined && state.deps.now() - last < 60000) throw fetchFailure("upstream");
        if (state.gofilePending.has(pageUrl)) throw fetchFailure("upstream");
        state.gofilePending.add(pageUrl);
        let capture;
        try {
            capture = await state.deps.browserCapture({ pageUrl, responsePrefix: `https://api.gofile.io/contents/${id}`, signal });
            if (!signal.aborted) state.gofileCaptures.set(pageUrl, state.deps.now());
        } catch (err) {
            if (!signal.aborted && err.fetchCode !== "browser_missing")
                state.gofileCaptures.set(pageUrl, state.deps.now());
            throw err;
        } finally {
            state.gofilePending.delete(pageUrl);
        }
        if (capture.status === 429) throw fetchFailure("rate_limited");
        let result;
        try { result = JSON.parse(capture.body); } catch { throw fetchFailure("upstream"); }
        if (String(result.status).includes("rateLimit")) throw fetchFailure("rate_limited");
        if (result.status === "error-notFound") throw fetchFailure("not_found");
        if (result.status === "error-notPremium") throw fetchFailure("premium_required");
        if (capture.status !== 200 || result.status !== "ok" || !result.data) throw fetchFailure("upstream");
        const data = result.data;
        if (data.canAccess === false)
            throw fetchFailure(data.password || data.hasPassword || data.passwordProtected ? "password_protected" : "not_found");
        let files;
        if (data.type === "folder") {
            const children = Object.entries(data.children || {});
            if (!children.length || children.some(([, file]) => file?.type !== "file") ||
                (result.metadata?.hasNextPage || data.metadata?.hasNextPage) || children.length < data.childrenCount)
                throw fetchFailure("folder_unsupported");
            files = children.map(([key, file]) => ({ ...file, id: file.id || key }));
        } else if (data.type === "file") files = [{ ...data, id: data.id || id }];
        else throw fetchFailure("upstream");
        const cookie = capture.cookies?.find((item) => item.name === "accountToken" && item.value && /^\.?gofile\.io$/.test(item.domain || ""));
        if (!cookie || /[;\r\n]/.test(cookie.value)) throw fetchFailure("upstream");
        const page = { name: data.name, files, cookie: `accountToken=${cookie.value}`, time: state.deps.now() };
        state.gofilePages.set(pageUrl, page);
        return page;
}

function fetchName(headers, url, fallback) {
    const disposition = headers["content-disposition"] || "";
    const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition);
    const ordinary = /filename\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(disposition);
    let name = extended?.[1] || ordinary?.[1] || ordinary?.[2]?.trim() || fallback || url.pathname.split("/").pop() || "download";
    if (extended || (!ordinary && !fallback)) {
        try { name = decodeURIComponent(name); } catch { /* retain original */ }
    }
    return safeName(name);
}

async function handleFetch(req, res, url, state) {
    const controller = new AbortController();
    const close = () => { if (!res.writableFinished) controller.abort(); };
    res.once("close", close);
    try {
        const page = checkedUrl(url.searchParams.get("url") || "");
        const resolver = fetchResolvers.find((entry) => entry.match(page));
        const gofile = resolver === fetchResolvers[1];
        if (url.pathname === "/list") {
            if (!gofile) throw fetchFailure("bad_url");
            const key = `https://gofile.io/d/${page.pathname.split("/")[2]}`;
            const cached = state.gofilePages.get(key);
            const capture = await gofileCapture(page, state, controller.signal,
                cached && state.deps.now() - cached.time >= 60000 ? cached : undefined);
            return reply(res, 200, { name: capture.name, files: capture.files.map(({ id, name, size }) => ({ id, name, size: size ?? null })) });
        }
        const range = req.headers.range;
        const match = range && /^bytes=(\d+)-$/.exec(range);
        if (range && !match) throw fetchFailure("range_unsupported");
        const key = page.href;
        let entry = gofile ? undefined : state.fetchCache.get(key);
        if (!entry || entry.expires <= state.deps.now()) {
            entry = await resolver.resolve(page, state, controller.signal);
            if (!gofile) state.fetchCache.set(key, entry);
        }
        let result;
        for (let attempt = 0; attempt < 2; attempt++) {
            result = await upstreamRequest(entry.url, {
                gofile: entry.gofile,
                headers: { "User-Agent": FETCH_UA, ...(range ? { Range: range } : {}), ...(entry.cookie ? { Cookie: entry.cookie } : {}) },
            }, state, controller.signal);
            if (attempt === 0 && (result.expired || [401, 403, 404, 410].includes(result.response.statusCode))) {
                result.response.destroy();
                if (!gofile) state.fetchCache.delete(key);
                entry = await resolver.resolve(page, state, controller.signal, entry.capture);
                if (!gofile) state.fetchCache.set(key, entry);
                continue;
            }
            break;
        }
        const { response, url: finalUrl } = result;
        if (result.expired) { response.destroy(); if (!gofile) state.fetchCache.delete(key); throw fetchFailure("upstream"); }
        const status = response.statusCode;
        if (status !== 200 && status !== 206) {
            response.destroy();
            throw fetchFailure([404, 410].includes(status) ? "not_found" : "upstream");
        }
        if (match && Number(match[1]) > 0 && status === 200) {
            response.destroy(); throw fetchFailure("range_unsupported");
        }
        if (/^\s*text\/html(?:\s*;|$)/i.test(response.headers["content-type"] || "")) {
            response.destroy(); throw fetchFailure("not_a_file");
        }
        const contentRange = response.headers["content-range"];
        if (status === 206 && !/^bytes \d+-\d+\/(?:\d+|\*)$/i.test(contentRange || "")) {
            response.destroy(); throw fetchFailure("upstream");
        }
        const length = response.headers["content-length"];
        const total = status === 206 ? contentRange.split("/")[1] : length;
        const headers = {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "no-store",
            "X-File-Name": encodeURIComponent(fetchName(response.headers, finalUrl, entry.name)),
        };
        if (length !== undefined) headers["Content-Length"] = length;
        if (status === 206) headers["Content-Range"] = contentRange;
        if (total !== undefined && /^\d+$/.test(total)) headers["X-File-Size"] = total;
        res.writeHead(status, headers);
        await pipeline(response, res);
    } catch (err) {
        if (res.destroyed) return;
        if (res.headersSent) return res.destroy();
        const code = ["browser_timeout", "browser_failed"].includes(err.fetchCode) ? "upstream" : err.fetchCode || "upstream";
        const status = { bad_url: 400, blocked_address: 403, not_found: 404, not_a_file: 415, range_unsupported: 502, upstream: 502, browser_missing: 424, folder_unsupported: 422, password_protected: 403, rate_limited: 429, premium_required: 402, file_unavailable: 409 }[code] || 502;
        reply(res, status, { error: { code } });
    } finally {
        res.removeListener("close", close);
    }
}

function reply(res, code, body) {
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
}

async function handle(req, res, state) {
    const origin = req.headers.origin;
    const host = req.headers.host;
    const isExtract =
        new URL(req.url, "http://local").pathname.split("/")[1] === "extract";
    const deny = (code) =>
        isExtract
            ? extractError(res, 403, code)
            : reply(res, 403, { error: code });
    // Host: stops DNS rebinding; Origin: only the CloudGram page, not any
    // other website open in the browser
    if (
        host !== `127.0.0.1:${state.activePort}` &&
        host !== `localhost:${state.activePort}`
    )
        return deny("host");
    const url = new URL(req.url, "http://local");
    const route = url.pathname.split("/").filter(Boolean);

    // The player has no Origin or header to show: the token in its address,
    // which only the page was given, is what lets it in.
    if (route[0] === "play" && route.length >= 3) {
        const session = sessions.get(route[1]);
        if (!session || !["GET", "HEAD"].includes(req.method))
            return reply(res, 404, { error: "not found" });
        return play(req, res, session);
    }

    if (
        /^\/convert\/play\/[^/]+\/video\.mp4$/.test(url.pathname) &&
        ["GET", "HEAD"].includes(req.method)
    ) {
        if (origin && !ORIGINS.has(origin)) return deny("origin");
        if (origin) {
            res.setHeader("Access-Control-Allow-Origin", origin);
            res.setHeader("Vary", "Origin");
            res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
        }
        try {
            return playConvert(req, res, route[2]);
        } catch {
            if (res.headersSent) return res.destroy();
            return reply(res, 500, { error: { code: "convert_failed" } });
        }
    }

    if (!ORIGINS.has(origin)) return deny("origin");
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader(
        "Access-Control-Allow-Methods",
        "GET, HEAD, POST, PUT, DELETE",
    );
    res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, X-CloudGram, X-Job-Token, Range",
    );
    res.setHeader(
        "Access-Control-Expose-Headers",
        "Content-Length, Content-Range, Accept-Ranges",
    );
    if (req.method === "GET" && url.pathname === "/fetch")
        res.setHeader(
            "Access-Control-Expose-Headers",
            "Content-Length, Content-Range, Accept-Ranges, X-File-Name, X-File-Size",
        );
    // Chrome asks before a public page may reach a local program
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    res.setHeader("Access-Control-Max-Age", "600");
    if (req.method === "OPTIONS") {
        res.writeHead(204);
        return res.end();
    }
    if (req.headers["x-cloudgram"] !== "1") return deny("header");

    if (req.method === "GET" && ["/fetch", "/list"].includes(url.pathname))
        return handleFetch(req, res, url, state);

    if (isExtract) return handleExtract(req, res, url, route, state);
    if (route[0] === "convert") {
        try {
            return await handleConvert(req, res, url, route, state);
        } catch {
            if (res.headersSent) return res.destroy();
            return reply(res, 500, { error: { code: "convert_failed" } });
        }
    }

    if (req.method === "GET" && url.pathname === "/status")
        return reply(res, 200, {
            ok: true,
            version: 2,
            build: BUILD,
            platform: process.platform,
            idleExitMs: IDLE_EXIT_MS,
            players: Object.keys(players()),
            ffmpeg: has(FFMPEG),
            ffprobe: has(FFPROBE),
            convert: true,
            fetch: true,
            folders: true,
            sites: ["filester", "gofile"],
        });

    if (req.method === "POST" && url.pathname === "/jobs") {
        const piece = Number(url.searchParams.get("piece"));
        const limit = Number(url.searchParams.get("limit"));
        const ext = /^[a-z0-9]{1,5}$/i.test(url.searchParams.get("ext") ?? "")
            ? url.searchParams.get("ext")
            : "bin";
        if (!(piece >= 1024 && limit >= piece && limit <= 2 ** 33))
            return reply(res, 400, { error: "size" });
        if (!has(FFMPEG) || !has(FFPROBE))
            return reply(res, 412, { error: "ffmpeg" });
        if (busy()) return reply(res, 409, { error: "busy" });
        sweep();
        const id = crypto.randomBytes(8).toString("hex");
        const job = { dir: path.join(ROOT, id), state: "uploading", parts: [] };
        fs.mkdirSync(job.dir, { recursive: true });
        jobs.set(id, job);
        const input = `in.${ext}`;
        try {
            await pipeline(
                req,
                fs.createWriteStream(path.join(job.dir, input)),
            );
        } catch {
            // the page closed or cancelled while sending
            jobs.delete(id);
            rm(job.dir);
            return undefined;
        }
        const size = fs.statSync(path.join(job.dir, input)).size;
        job.state = "splitting";
        const task = split(job, input, size, piece, limit);
        splitTasks.add(task);
        void task.finally(() => {
            splitTasks.delete(task);
            notifyIdle();
        });
        return reply(res, 202, { id });
    }

    if (req.method === "POST" && url.pathname === "/play") {
        let want;
        try {
            want = JSON.parse((await readBody(req, 4096)).toString());
        } catch {
            return reply(res, 400, { error: "body" });
        }
        const size = Number(want?.size);
        if (!(Number.isSafeInteger(size) && size > 0))
            return reply(res, 400, { error: "size" });
        const exe = Object.hasOwn(PLAYERS, want?.player)
            ? players()[want.player]
            : undefined;
        if (!exe) return reply(res, 412, { error: "player" });
        const type = /^[\w.+-]+\/[\w.+-]+$/.test(want.type ?? "")
            ? want.type
            : "application/octet-stream";
        const token = crypto.randomBytes(16).toString("hex");
        if (sessions.size >= MAX_SESSIONS)
            closeSession(sessions.keys().next().value);
        sessions.set(token, {
            size,
            type,
            seen: Date.now(),
            lastPlay: Date.now(),
            playing: 0,
            next: 0,
            queue: [],
            waiters: [],
            pending: new Map(),
        });
        const address = `http://127.0.0.1:${PORT}/play/${token}/${encodeURIComponent(
            safeName(want.name),
        )}`;
        // a fixed program and one argument made here, never through a shell
        const child = spawn(exe, [address], {
            detached: true,
            stdio: "ignore",
        });
        child.on("error", () => closeSession(token));
        child.unref();
        return reply(res, 200, { token, url: address });
    }

    if (route[0] === "bridge" && sessions.has(route[1])) {
        const session = sessions.get(route[1]);
        session.seen = Date.now();
        if (req.method === "DELETE" && route.length === 2) {
            closeSession(route[1]);
            return reply(res, 200, { ok: true });
        }
        if (req.method === "GET" && route[2] === "next") {
            const request = session.queue.shift();
            if (request) return reply(res, 200, request);
            res.timer = setTimeout(() => {
                session.waiters = session.waiters.filter((w) => w !== res);
                res.writeHead(204);
                res.end();
            }, POLL_MS);
            res.on("close", () => {
                clearTimeout(res.timer);
                session.waiters = session.waiters.filter((w) => w !== res);
            });
            session.waiters.push(res);
            return undefined;
        }
        if (req.method === "POST" && route.length === 3) {
            const waiting = session.pending.get(route[2]);
            if (!waiting) return reply(res, 404, { error: "request" });
            session.pending.delete(route[2]);
            if (url.searchParams.has("error")) {
                waiting.reject(new Error("page could not read"));
                return reply(res, 200, { ok: true });
            }
            try {
                waiting.resolve(await readBody(req, 2 * CHUNK));
            } catch (error) {
                waiting.reject(error);
                return reply(res, 400, { error: "body" });
            }
            return reply(res, 200, { ok: true });
        }
    }

    const job = jobs.get(route[1]);
    if (route[0] === "jobs" && job) {
        if (req.method === "GET" && route.length === 2)
            return reply(res, 200, {
                state: job.state,
                parts: job.parts,
                error: job.error,
            });
        if (
            req.method === "GET" &&
            route[2] === "parts" &&
            job.state === "done"
        ) {
            const n = Number(route[3]);
            if (!Number.isInteger(n) || n < 0 || n >= job.parts.length)
                return reply(res, 404, { error: "part" });
            res.writeHead(200, {
                "Content-Type": "video/mp4",
                "Content-Length": job.parts[n],
            });
            return pipeline(
                fs.createReadStream(partFile(job.dir, n)),
                res,
            ).catch(() => {});
        }
        if (req.method === "DELETE" && route.length === 2) {
            jobs.delete(route[1]);
            rm(job.dir);
            return reply(res, 200, { ok: true });
        }
    }
    return reply(res, 404, { error: "not found" });
}

// Archive tools are discovered only from these fixed locations and PATH names.
export async function findExtractors(env = process.env, deps = {}) {
    const execute = deps.execFile || execFile;
    const candidates = [];
    const add = (id, executable, args, formats) => {
        if (executable) candidates.push({ id, executable, args, formats });
    };
    const addPath = (id, name, args, formats) => {
        for (const dir of (env.PATH || "").split(path.delimiter)) {
            if (!dir || !path.isAbsolute(dir)) continue;
            const executable = path.join(
                dir,
                process.platform === "win32" ? `${name}.exe` : name,
            );
            try {
                if ((deps.statSync || fs.statSync)(executable).isFile())
                    add(id, executable, args, formats);
            } catch {
                // Ignore missing or inaccessible PATH entries.
            }
        }
    };
    for (const root of [env.ProgramFiles, env["ProgramFiles(x86)"]])
        if (root)
            add("7z", path.join(root, "7-Zip", "7z.exe"), ["i"], ["7z", "rar"]);
    for (const name of ["7z", "7zz", "7za"])
        addPath("7z", name, ["i"], ["7z", "rar"]);
    if (env.ProgramFiles)
        add(
            "unrar",
            path.join(env.ProgramFiles, "WinRAR", "UnRAR.exe"),
            [],
            ["rar"],
        );
    addPath("unrar", "unrar", [], ["rar"]);
    if (env.SystemRoot)
        add(
            "bsdtar",
            path.join(env.SystemRoot, "System32", "tar.exe"),
            ["--version"],
            ["rar"],
        );
    addPath("bsdtar", "tar", ["--version"], ["rar"]);
    const found = [];
    for (const candidate of candidates) {
        const result = await new Promise((resolve) => {
            execute(
                candidate.executable,
                candidate.args,
                {
                    timeout: 3000,
                    windowsHide: true,
                    shell: false,
                    cwd: os.tmpdir(),
                    env: { ...env, NoDefaultCurrentDirectoryInExePath: "1" },
                },
                (error, stdout, stderr) =>
                    resolve({
                        error,
                        text: String(stdout || "") + String(stderr || ""),
                    }),
            );
        });
        if (
            result.error &&
            !(
                candidate.id === "unrar" &&
                typeof result.error.code === "number" &&
                /unrar|winrar/i.test(result.text)
            )
        )
            continue;
        if (candidate.id === "bsdtar" && !/libarchive/i.test(result.text))
            continue;
        let formats = candidate.formats;
        if (candidate.id === "7z") {
            const section =
                result.text
                    .split(/^Formats:\s*$/m)[1]
                    ?.split(/^Codecs:\s*$/m)[0] || "";
            const names = [
                ...section.matchAll(
                    /^[ \t]*\d+[ \t]+[^\r\n]*?[ \t]{2,}(\S+)[ \t]{2,}/gm,
                ),
            ].map((match) => match[1].toLowerCase());
            formats = [
                ...new Set(
                    names.map((name) => (name === "rar5" ? "rar" : name)),
                ),
            ];
            if (!formats.length) continue;
        }
        const version =
            result.text.split(/\r?\n/).find((line) => line.trim()) || "";
        found.push({
            id: candidate.id,
            path: candidate.executable,
            version,
            formats,
            canList: candidate.id === "7z",
        });
    }
    return found;
}

export function pickExtractor(extractors, format) {
    return (
        (["7z", "rar"].includes(format) &&
            extractors.find(
                (item) => item.canList && item.formats.includes(format),
            )) ||
        null
    );
}

export function parseListing(text) {
    const [header = "", body = ""] = text.split(/^----------\s*$/m);
    const fields = (block) =>
        Object.fromEntries(
            block
                .split(/\r?\n/)
                .map((line) => {
                    const at = line.indexOf(" = ");
                    return at < 0
                        ? null
                        : [line.slice(0, at), line.slice(at + 3)];
                })
                .filter(Boolean),
        );
    const info = fields(header);
    const entries = body
        .trim()
        .split(/\r?\n\s*\r?\n/)
        .filter(Boolean)
        .map((block) => {
            const f = fields(block);
            const rawPath = f.Path || "";
            const attributes = f.Attributes || "";
            return {
                path: rawPath.replaceAll("\\", "/"),
                rawPath,
                size: Number(f.Size || 0),
                packedSize: f["Packed Size"] ? Number(f["Packed Size"]) : 0,
                isDir:
                    f.Folder === "+" ||
                    /^(?:D|[^ ]*D[^ ]*)(?:\s|$)/.test(attributes),
                encrypted: f.Encrypted === "+",
                isSymlink:
                    Boolean(f["Symbolic Link"]) ||
                    /^l/.test(attributes) ||
                    /^[A-Z]*L[A-Z]*(?:\s|$)/.test(attributes),
                isHardlink: Boolean(f["Hard Link"] || f["Copy Link"]),
                isAlternateStream:
                    f["Alternate Stream"] === "+" || rawPath.includes(":"),
                attributes,
            };
        });
    return {
        type: info.Type || "",
        solid: info.Solid === "+",
        headerEncrypted: false,
        entries,
    };
}

const EXTRACT_LIMITS = {
    entries: 5000,
    totalSize: 4 * 1024 ** 3,
    ratio: 200,
    ratioThreshold: 64 * 1024 ** 2,
    depth: 32,
};
const failure = (code) => ({
    ok: false,
    code,
    message: code.replaceAll("_", " "),
});

export function validateListing(
    listing,
    { archiveSize, password, limits = {} } = {},
) {
    const cap = { ...EXTRACT_LIMITS, ...limits };
    if (listing.entries.length > cap.entries)
        return failure("too_many_entries");
    let total = 0;
    const seen = new Set();
    for (const entry of listing.entries) {
        const name = entry.path;
        const raw = entry.rawPath ?? name;
        const segments = typeof name === "string" ? name.split("/") : [];
        if (
            !name ||
            !raw ||
            /^[\\/]/.test(raw) ||
            /^[a-z]:/i.test(raw) ||
            /[\\\x00-\x1f\x7f-\x9f]/.test(name) ||
            /[\x00-\x1f\x7f-\x9f]/.test(raw) ||
            raw.replaceAll("\\", "/") !== name ||
            segments.some(
                (part) =>
                    !part ||
                    part === "." ||
                    part === ".." ||
                    /[. ]$/.test(part) ||
                    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
            )
        )
            return failure("unsafe_path");
        if (segments.length > cap.depth) return failure("too_deep");
        if (entry.isSymlink || entry.isHardlink) return failure("link");
        if (entry.isAlternateStream || name.includes(":"))
            return failure("stream");
        if (entry.encrypted && !password) return failure("needs_password");
        const key = name.toLowerCase();
        if (seen.has(key)) return failure("duplicate_path");
        seen.add(key);
        if (!Number.isSafeInteger(entry.size) || entry.size < 0)
            return failure("too_large");
        total += entry.size;
        if (total > cap.totalSize) return failure("too_large");
    }
    if (
        total > cap.ratioThreshold &&
        (!(archiveSize > 0) || total / archiveSize > cap.ratio)
    )
        return failure("ratio");
    return { ok: true };
}

export function buildExtractArgs(extractor, { archivePath, outDir }) {
    if (extractor.id === "7z")
        return {
            command: extractor.path,
            args: [
                "x",
                "-y",
                "-bso0",
                "-bsp0",
                `-o${outDir}`,
                "--",
                archivePath,
            ],
            passwordViaStdin: true,
        };
    if (extractor.id === "unrar")
        return {
            command: extractor.path,
            args: [
                "x",
                "-y",
                "-o+",
                "-idq",
                "--",
                archivePath,
                outDir + path.sep,
            ],
            passwordViaStdin: true,
        };
    if (extractor.id === "bsdtar")
        return {
            command: extractor.path,
            args: ["-xf", archivePath, "-C", outDir],
            passwordViaStdin: true,
        };
    throw new Error("Unknown extractor");
}

export function buildListArgs(extractor, { archivePath }) {
    if (extractor.id === "7z")
        return {
            command: extractor.path,
            args: ["l", "-slt", "--", archivePath],
            passwordViaStdin: true,
        };
    if (extractor.id === "unrar")
        return {
            command: extractor.path,
            args: ["lt", "-idq", "--", archivePath],
            passwordViaStdin: true,
        };
    if (extractor.id === "bsdtar")
        return {
            command: extractor.path,
            args: ["-tvf", archivePath],
            passwordViaStdin: true,
        };
    throw new Error("Unknown extractor");
}

function killExtractor(child) {
    if (!child?.pid) {
        child?.kill("SIGKILL");
    } else if (process.platform === "win32") {
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            timeout: 3000,
            windowsHide: true,
            stdio: "ignore",
        });
    } else {
        try {
            process.kill(-child.pid, "SIGKILL");
        } catch {
            child.kill("SIGKILL");
        }
    }
}

export function runExtractor(
    spec,
    {
        password,
        timeoutMs = 30000,
        signal,
        maxOutputBytes = 8 * 1024 * 1024,
        cwd = os.tmpdir(),
        onChild,
    } = {},
    deps = {},
) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted)
            return reject(signal.reason || new Error("Aborted"));
        if (password && /[\r\n\0]/.test(password))
            return reject(new Error("unsupported characters in the password"));
        const child = (deps.spawn || spawn)(spec.command, spec.args, {
            shell: false,
            windowsHide: true,
            cwd,
            detached: process.platform !== "win32",
            env: { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" },
            stdio: [password ? "pipe" : "ignore", "pipe", "pipe"],
        });
        onChild?.(child);
        let stdout = "",
            stderr = "",
            bytes = 0,
            stopped;
        const stop = (error) => {
            stopped ||= error;
            (deps.killExtractor || killExtractor)(child);
        };
        const capture = (which, chunk) => {
            bytes += chunk.length;
            if (bytes > maxOutputBytes)
                return stop(new Error("Extractor output limit exceeded"));
            if (which === "out") stdout += chunk.toString();
            else stderr += chunk.toString();
        };
        child.stdout.on("data", (chunk) => capture("out", chunk));
        child.stderr.on("data", (chunk) => capture("err", chunk));
        const abort = () => stop(signal.reason || new Error("Aborted"));
        signal?.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(
            () => stop(new Error("Extractor timed out")),
            timeoutMs,
        );
        if (password) {
            child.stdin.on("error", () => {});
            child.stdin.end(`${password}\n`);
        }
        child.on("error", (error) => {
            stopped ||= error;
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            if (stopped) reject(stopped);
            else resolve({ code, stdout, stderr });
        });
    });
}

export function classifyFailure({ code, stderr = "", stdout = "" }) {
    stderr = `${stderr}\n${stdout}`;
    if (/wrong password|password is incorrect/i.test(stderr))
        return "wrong_password";
    if (
        /enter password|break signaled|encrypted headers|password required/i.test(
            stderr,
        )
    )
        return "needs_password";
    if (/unsupported|not supported/i.test(stderr)) return "unsupported";
    if (
        /corrupt|data error|crc failed|unexpected end|cannot open.*archive|is not archive/i.test(
            stderr,
        )
    )
        return "corrupt";
    return "unknown";
}

export function verifyExtracted(outDir, listing, limits = {}) {
    const cap = { ...EXTRACT_LIMITS, ...limits };
    const expected = new Map(
        listing.entries.map((entry) => [entry.path.toLowerCase(), entry]),
    );
    const files = Object.create(null);
    const dirs = [];
    let total = 0;
    try {
        const root = fs.realpathSync(outDir);
        function walk(dir, prefix = "") {
            for (const name of fs.readdirSync(dir)) {
                const relative = prefix ? `${prefix}/${name}` : name;
                const abs = path.join(dir, name);
                const stat = fs.lstatSync(abs);
                if (stat.isSymbolicLink()) throw new Error("link");
                const real = fs.realpathSync(abs);
                const inside = path.relative(root, real);
                if (
                    !inside ||
                    inside === ".." ||
                    inside.startsWith(`..${path.sep}`) ||
                    path.isAbsolute(inside)
                )
                    throw new Error("outside");
                const entry = expected.get(relative.toLowerCase());
                if (stat.isDirectory()) {
                    if (entry && !entry.isDir) throw new Error("type");
                    if (
                        !entry &&
                        !listing.entries.some((item) =>
                            item.path
                                .toLowerCase()
                                .startsWith(`${relative.toLowerCase()}/`),
                        )
                    )
                        throw new Error("extra");
                    dirs.push(relative);
                    walk(abs, relative);
                } else if (stat.isFile()) {
                    if (stat.nlink > 1) throw new Error("link");
                    if (!entry || entry.isDir) throw new Error("extra");
                    if (stat.size !== entry.size) throw new Error("size");
                    total += stat.size;
                    if (total > cap.totalSize) throw new Error("too_large");
                    files[relative] = { abs, size: stat.size };
                } else throw new Error("type");
            }
        }
        walk(root);
        for (const entry of listing.entries)
            if (
                !entry.isDir &&
                !Object.keys(files).some(
                    (name) => name.toLowerCase() === entry.path.toLowerCase(),
                )
            )
                throw new Error("missing");
        return { ok: true, files, dirs };
    } catch (error) {
        return { ok: false, code: error.message, message: error.message };
    }
}

const jobRoots = new Set();
const extractCleanups = new Set();
process.once("exit", () => {
    for (const cleanup of extractCleanups) {
        try { cleanup(); } catch { /* continue cleanup */ }
    }
    for (const root of jobRoots) {
        try { fs.rmSync(root, { recursive: true, force: true }); }
        catch { /* continue cleanup */ }
    }
});
export function makeJobDir(baseTmp = os.tmpdir()) {
    const base = path.join(baseTmp, "cloudgram-helper-extract");
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    const root = fs.mkdtempSync(path.join(base, "job-"));
    fs.chmodSync(root, 0o700);
    const outDir = path.join(root, "out");
    fs.mkdirSync(outDir, { mode: 0o700 });
    jobRoots.add(path.resolve(root));
    return { root, archivePath: path.join(root, "archive"), outDir };
}

export function removeJobDir(root) {
    const resolved = path.resolve(root);
    if (!jobRoots.has(resolved))
        throw new Error("Not an extractor job directory");
    fs.rmSync(resolved, { recursive: true, force: true });
    jobRoots.delete(resolved);
}

const ARCHIVE_CHUNK = 8 * 1024 ** 2;
const MAX_ARCHIVE = 8 * 1024 ** 3;
const EXTRACT_IDLE = 30 * 60000;

function extractError(
    res,
    status,
    code,
    message = code.replaceAll("_", " "),
    extra = {},
) {
    return reply(res, status, { error: { code, message }, ...extra });
}

function activeJob(job) {
    return ["listing", "extracting", "verifying"].includes(job.state);
}

async function stopJob(job) {
    job.controller?.abort(new Error("aborted"));
    await Promise.all(
        [...(job.streams || [])].map(({ stream, res }) => {
            res.destroy();
            return new Promise((resolve) => {
                if (stream.closed) return resolve();
                stream.once("close", resolve);
                stream.destroy();
            });
        }),
    );
    if (job.task) {
        let timer;
        try {
            await Promise.race([
                job.task,
                new Promise((resolve) => {
                    timer = setTimeout(resolve, 5000);
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }
}

async function runJob(job, password, state) {
    const controller = new AbortController();
    job.controller = controller;
    let monitor;
    let limitExceeded = false;
    const invoke = async (spec, timeoutMs, outDir) => {
        let timer;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => {
                controller.abort(new Error("timeout"));
                reject(new Error("timeout"));
            }, timeoutMs);
        });
        try {
            // outDir is supplied to injected extractors for test isolation.
            return await Promise.race([
                state.deps.runExtractor(
                    spec,
                    {
                        password,
                        timeoutMs,
                        signal: controller.signal,
                        outDir,
                        cwd: job.root,
                        onChild: (child) => {
                            job.child = child;
                        },
                    },
                    { killExtractor: state.deps.killExtractor },
                ),
                timeout,
            ]);
        } finally {
            clearTimeout(timer);
            delete job.child;
        }
    };
    try {
        const extractor = pickExtractor(state.extractors, job.format);
        const result = await invoke(
            buildListArgs(extractor, job),
            state.deps.listTimeoutMs,
        );
        if (job.deleted || controller.signal.aborted)
            throw controller.signal.reason || new Error("aborted");
        if (result.code !== 0) throw new Error(classifyFailure(result));
        const listing = parseListing(result.stdout);
        listing.archiveSize = job.size;
        const valid = validateListing(listing, {
            archiveSize: job.size,
            password,
            limits: state.limits,
        });
        if (!valid.ok) throw new Error(valid.code);
        const totalBytes = listing.entries.reduce((sum, e) => sum + e.size, 0);
        const disk = await state.deps.statfs(state.base);
        if (job.deleted || controller.signal.aborted)
            throw controller.signal.reason || new Error("aborted");
        if (
            Number(disk.bavail) * Number(disk.bsize) <
            totalBytes * 1.05 + 1024 ** 3
        )
            throw new Error("not enough free disk space");
        job.progress = { extractedBytes: 0, totalBytes };
        job.state = "extracting";
        let measuring;
        const measure = () => {
            if (measuring) return measuring;
            measuring = (async () => {
                try {
                    let bytes = 0;
                    let count = 0;
                    const pending = [job.outDir];
                    while (pending.length) {
                        const dir = await state.deps.opendir(pending.pop());
                        for await (const entry of dir) {
                            if (++count > 20000) {
                                limitExceeded = true;
                                controller.abort(new Error("too_large"));
                                return;
                            }
                            const file = path.join(dir.path, entry.name);
                            const stat = await state.deps.lstat(file);
                            if (stat.isDirectory()) pending.push(file);
                            else if (stat.isFile()) bytes += stat.size;
                        }
                    }
                    if (job.deleted) return;
                    job.progress.extractedBytes = bytes;
                    if (
                        bytes >
                            Math.min(
                                totalBytes * 1.05 + 1024 ** 2,
                                4 * 1024 ** 3,
                            ) ||
                        count > listing.entries.length + 16 ||
                        count > 5000
                    ) {
                        limitExceeded = true;
                        controller.abort(new Error("too_large"));
                    }
                } catch {
                    if (!job.deleted) controller.abort(new Error("verify"));
                }
            })().finally(() => {
                measuring = null;
            });
            return measuring;
        };
        monitor = setInterval(measure, 1000);
        let extracted;
        try {
            extracted = await invoke(
                buildExtractArgs(extractor, job),
                2 * 60 * 60 * 1000,
                job.outDir,
            );
            await measure();
        } finally {
            clearInterval(monitor);
        }
        if (job.deleted || controller.signal.aborted)
            throw controller.signal.reason || new Error("aborted");
        if (extracted.code !== 0) throw new Error(classifyFailure(extracted));
        job.state = "verifying";
        const verified = verifyExtracted(job.outDir, listing, state.limits);
        if (!verified.ok) {
            const error = new Error("verify");
            error.problem = verified.message;
            throw error;
        }
        job.files = verified.files;
        job.entries = listing.entries.map((entry, id) => ({
            id,
            path: entry.path,
            size: entry.size,
            isDir: entry.isDir,
        }));
        fs.rmSync(job.archivePath, { force: true });
        job.state = "ready";
    } catch (error) {
        if (job.deleted) return;
        const code =
            limitExceeded || error.message === "not enough free disk space"
                ? "too_large"
                : controller.signal.aborted
                ? controller.signal.reason?.message || "aborted"
                : error.message === "Extractor timed out"
                ? "timeout"
                : error.message;
        const known = [
            "needs_password",
            "wrong_password",
            "corrupt",
            "unsupported",
            "unsafe_path",
            "link",
            "too_many_entries",
            "too_large",
            "ratio",
            "too_deep",
            "stream",
            "duplicate_path",
            "verify",
            "timeout",
            "aborted",
        ];
        const safeCode = known.includes(code) ? code : "unknown";
        job.error = {
            code: safeCode,
            message:
                error.message === "not enough free disk space"
                    ? error.message
                    : safeCode === "verify" && error.problem
                    ? `verify: ${error.problem}`
                    : safeCode.replaceAll("_", " "),
        };
        fs.rmSync(job.outDir, { recursive: true, force: true });
        fs.mkdirSync(job.outDir, { recursive: true });
        fs.rmSync(job.archivePath, { force: true });
        job.state = "failed";
    } finally {
        clearInterval(monitor);
        delete job.controller;
        delete job.child;
        delete job.progress;
    }
}

function serveExtractFile(req, res, job, id) {
    if (job.state !== "ready") return extractError(res, 409, "not_ready");
    if (!/^(0|[1-9]\d*)$/.test(id)) return extractError(res, 404, "not_found");
    const entry = job.entries[Number(id)];
    if (!entry || entry.isDir || String(entry.id) !== id)
        return extractError(res, 404, "not_found");
    const file = Object.entries(job.files).find(
        ([name]) => name.toLowerCase() === entry.path.toLowerCase(),
    )?.[1];
    if (!file) return extractError(res, 404, "not_found");
    let fd;
    try {
        const before = fs.lstatSync(file.abs);
        if (
            !before.isFile() ||
            before.isSymbolicLink() ||
            before.nlink > 1 ||
            before.size !== entry.size
        )
            throw new Error("changed");
        fd = fs.openSync(file.abs, "r");
        const after = fs.fstatSync(fd);
        if (
            !after.isFile() ||
            after.nlink > 1 ||
            after.size !== entry.size ||
            after.dev !== before.dev ||
            after.ino !== before.ino
        )
            throw new Error("changed");
    } catch {
        if (fd !== undefined) fs.closeSync(fd);
        return extractError(res, 409, "changed");
    }
    const size = entry.size;
    let start = 0;
    let end = size - 1;
    let status = 200;
    if (req.headers.range !== undefined) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
        if (!match || (!match[1] && !match[2])) {
            fs.closeSync(fd);
            res.writeHead(416, { "Content-Range": `bytes */${size}` });
            return res.end();
        }
        if (match[1] === "") start = Math.max(0, size - Number(match[2]));
        else {
            start = Number(match[1]);
            if (match[2] !== "") end = Math.min(end, Number(match[2]));
        }
        if (start > end || start >= size) {
            fs.closeSync(fd);
            res.writeHead(416, { "Content-Range": `bytes */${size}` });
            return res.end();
        }
        status = 206;
    }
    res.writeHead(status, {
        "Content-Length": end - start + 1,
        "Accept-Ranges": "bytes",
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": "attachment",
        ...(status === 206
            ? { "Content-Range": `bytes ${start}-${end}/${size}` }
            : {}),
    });
    if (req.method === "HEAD" || size === 0) {
        fs.closeSync(fd);
        return res.end();
    }
    const stream = fs.createReadStream(file.abs, { fd, start, end });
    const active = { stream, res };
    job.streams.add(active);
    stream.on("close", () => job.streams.delete(active));
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
    return undefined;
}

async function handleExtract(req, res, url, route, state) {
    const { jobs: entries, deps, extractors } = state;
    if (req.method === "GET" && url.pathname === "/extract/capabilities")
        return reply(res, 200, {
            protocol: 1,
            formats: {
                "7z": Boolean(pickExtractor(extractors, "7z")),
                rar: Boolean(pickExtractor(extractors, "rar")),
            },
            extractors: extractors.map(({ id, version, formats, canList }) => ({
                id,
                version,
                formats,
                canList,
            })),
            limits: {
                maxEntries: 5000,
                maxTotalBytes: 4 * 1024 ** 3,
                maxArchiveBytes: MAX_ARCHIVE,
                chunkSize: ARCHIVE_CHUNK,
            },
            busy: [...entries.values()].some(activeJob),
        });
    if (req.method === "POST" && url.pathname === "/extract/jobs") {
        let body;
        try {
            const chunks = [];
            let length = 0;
            for await (const chunk of req.iterator({
                destroyOnReturn: false,
            })) {
                length += chunk.length;
                if (length > 4096) {
                    res.setHeader("Connection", "close");
                    req.resume();
                    req.once("end", () => req.destroy());
                    return extractError(res, 400, "input");
                }
                chunks.push(chunk);
            }
            body = JSON.parse(Buffer.concat(chunks).toString());
        } catch {
            return extractError(res, 400, "input");
        }
        if (
            !body ||
            typeof body.name !== "string" ||
            body.name.length > 255 ||
            !Number.isSafeInteger(body.size) ||
            body.size <= 0 ||
            !["7z", "rar"].includes(body.format)
        )
            return extractError(res, 400, "input");
        if (!pickExtractor(extractors, body.format))
            return extractError(
                res,
                422,
                "no_extractor",
                "Install 7-Zip; WinRAR/UnRAR alone is not enough yet",
            );
        if (body.size > MAX_ARCHIVE) return extractError(res, 413, "too_large");
        if (entries.size >= 3) return extractError(res, 429, "helper_busy");
        fs.mkdirSync(state.base, { recursive: true });
        const disk = await deps.statfs(state.base);
        if (
            Number(disk.bavail) * Number(disk.bsize) <
            2 * body.size + 1024 ** 3
        )
            return extractError(res, 413, "too_large");
        // Disk checks may overlap, so reserve the slot only after rechecking.
        if (entries.size >= 3) return extractError(res, 429, "helper_busy");
        const jobId = deps.randomBytes(16).toString("hex");
        const token = deps.randomBytes(32).toString("hex");
        const created = deps.now();
        const job = {
            ...makeJobDir(state.base),
            token: Buffer.from(token),
            size: body.size,
            received: 0,
            created,
            lastSeen: created,
            uploading: false,
            streams: new Set(),
            state: "uploading",
            format: body.format,
        };
        fs.closeSync(fs.openSync(job.archivePath, "w"));
        entries.set(jobId, job);
        return reply(res, 201, {
            jobId,
            token,
            chunkSize: ARCHIVE_CHUNK,
            expiresAt: created + EXTRACT_IDLE,
        });
    }
    if (route[1] !== "jobs" || !route[2] || route.length > 5)
        return extractError(res, 404, "not_found");
    const job = entries.get(route[2]);
    if (!job) return extractError(res, 404, "not_found");
    const token = Buffer.from(req.headers["x-job-token"] || "");
    if (
        token.length !== job.token.length ||
        !crypto.timingSafeEqual(token, job.token)
    )
        return extractError(res, 403, "token");
    job.lastSeen = deps.now();
    if (
        (req.method === "DELETE" && route.length === 3) ||
        (req.method === "POST" && route.length === 4 && route[3] === "done")
    ) {
        if (job.uploading) return extractError(res, 409, "busy");
        job.deleted = true;
        entries.delete(route[2]);
        await stopJob(job);
        removeJobDir(job.root);
        res.writeHead(204);
        return res.end();
    }
    if (
        (req.method === "GET" || req.method === "HEAD") &&
        route.length === 5 &&
        route[3] === "files"
    )
        return serveExtractFile(req, res, job, route[4]);
    if (req.method === "GET" && route.length === 3)
        return reply(res, 200, {
            state: job.state,
            received: job.received,
            size: job.size,
            ...(job.state === "failed" ? { error: job.error } : {}),
            ...(job.state === "extracting" ? { progress: job.progress } : {}),
            ...(job.state === "ready" ? { entries: job.entries } : {}),
        });
    if (req.method === "POST" && route.length === 4 && route[3] === "run") {
        let body;
        try {
            const chunks = [];
            let length = 0;
            for await (const chunk of req.iterator({
                destroyOnReturn: false,
            })) {
                length += chunk.length;
                if (length > 4096) {
                    res.setHeader("Connection", "close");
                    req.resume();
                    req.once("end", () => req.destroy());
                    return extractError(res, 400, "input");
                }
                chunks.push(chunk);
            }
            body = JSON.parse(Buffer.concat(chunks).toString());
        } catch {
            if (entries.get(route[2]) !== job || job.deleted)
                return extractError(res, 404, "not_found");
            return extractError(res, 400, "input");
        }
        if (entries.get(route[2]) !== job || job.deleted)
            return extractError(res, 404, "not_found");
        if (
            !body ||
            typeof body !== "object" ||
            Array.isArray(body) ||
            (body.password !== undefined &&
                (typeof body.password !== "string" ||
                    body.password.length > 1024))
        )
            return extractError(res, 400, "input");
        if (body.password && /[\r\n\0]/.test(body.password))
            return extractError(
                res,
                400,
                "password_chars",
                "unsupported characters in the password",
            );
        if (job.received !== job.size || job.uploading)
            return extractError(res, 409, "incomplete");
        if (job.state !== "uploading")
            return extractError(res, 409, "already_run");
        if ([...entries.values()].some(activeJob))
            return extractError(res, 429, "helper_busy");
        job.state = "listing";
        job.task = runJob(job, body.password, state);
        void job.task.finally(notifyIdle);
        return reply(res, 202, { state: "listing" });
    }
    if (req.method !== "PUT" || route.length !== 4 || route[3] !== "source")
        return extractError(res, 404, "not_found");
    if (job.state !== "uploading") return extractError(res, 409, "already_run");
    const rawOffset = url.searchParams.get("offset");
    const offset = Number(rawOffset);
    if (
        rawOffset === null ||
        !/^\d+$/.test(rawOffset) ||
        !Number.isSafeInteger(offset)
    )
        return extractError(res, 400, "offset");
    if (job.uploading || offset > job.received)
        return extractError(res, 409, "offset", "Unexpected offset", {
            received: job.received,
        });
    if (Number(req.headers["content-length"]) > ARCHIVE_CHUNK) {
        req.resume();
        req.once("end", () => req.destroy());
        return extractError(res, 413, "too_large");
    }
    job.uploading = true;
    job.uploadStarted = deps.now();
    let file;
    let timedOut = false;
    let idleTimer;
    let finishUpload;
    job.uploadDone = new Promise((resolve) => {
        finishUpload = resolve;
    });
    const expire = () => {
        timedOut = true;
        if (!res.headersSent) extractError(res, 408, "timeout");
        req.destroy();
    };
    const resetIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(expire, deps.putIdleMs);
    };
    job.cancelUpload = expire;
    resetIdle();
    const maxTimer = setTimeout(expire, deps.putMaxMs);
    let length = 0;
    let problem;
    try {
        if (offset === job.received)
            file = await fs.promises.open(job.archivePath, "r+");
        if (entries.get(route[2]) !== job || job.deleted)
            throw new Error("deleted");
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
            resetIdle();
            if (entries.get(route[2]) !== job || job.deleted)
                throw new Error("deleted");
            length += chunk.length;
            if (length > ARCHIVE_CHUNK || offset + length > job.size) {
                problem = 413;
                break;
            }
            if (offset < job.received && offset + length > job.received) {
                problem = 409;
                break;
            }
            if (file) {
                let written = 0;
                while (written < chunk.length) {
                    if (entries.get(route[2]) !== job || job.deleted)
                        throw new Error("deleted");
                    const result = await file.write(
                        chunk,
                        written,
                        chunk.length - written,
                        offset + length - chunk.length + written,
                    );
                    written += result.bytesWritten;
                }
            }
        }
        if (job.deleted) throw new Error("deleted");
        if (problem && file) await file.truncate(job.received);
        if (!problem && file) job.received += length;
    } catch (error) {
        if (file && !job.deleted) await file.truncate(job.received);
        if (!timedOut && !job.deleted) throw error;
    } finally {
        clearTimeout(idleTimer);
        clearTimeout(maxTimer);
        if (file) await file.close();
        job.uploading = false;
        delete job.cancelUpload;
        finishUpload();
    }
    if (job.deleted) return extractError(res, 404, "not_found");
    if (timedOut) return;
    if (problem) {
        req.resume();
        req.once("end", () => req.destroy());
        return extractError(
            res,
            problem,
            problem === 413 ? "too_large" : "offset",
            problem === 413 ? "too large" : "Unexpected offset",
            problem === 409 ? { received: job.received } : {},
        );
    }
    return reply(res, 200, { received: job.received });
}

export async function startHelper({ port = PORT, deps = {} } = {}) {
    const state = {
        activePort: port,
        base: deps.jobBase || os.tmpdir(),
        deps: {
            now: deps.now || Date.now,
            fetchRequest: deps.fetchRequest || https.request,
            fetchLookup: deps.fetchLookup || dns.lookup,
            browserCapture: deps.browserCapture || browserCapture,
            statfs: deps.statfs || fs.promises.statfs,
            open: deps.open || fs.promises.open,
            opendir: deps.opendir || fs.promises.opendir,
            lstat: deps.lstat || fs.promises.lstat,
            randomBytes: deps.randomBytes || crypto.randomBytes,
            runExtractor: deps.runExtractor || runExtractor,
            listTimeoutMs: deps.listTimeoutMs ?? 60000,
            putIdleMs: deps.putIdleMs ?? 60000,
            putMaxMs: deps.putMaxMs ?? 600000,
            killExtractor: deps.killExtractor || killExtractor,
        },
        extractors: deps.extractors ?? (await findExtractors()),
        jobs: new Map(),
        fetchCache: new Map(),
        gofileCaptures: new Map(),
        gofilePages: new Map(),
        gofilePending: new Set(),
    };
    const root = path.join(state.base, "cloudgram-helper-extract");
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const dir = path.join(root, entry.name);
        if (
            entry.isDirectory() &&
            !jobRoots.has(path.resolve(dir)) &&
            state.deps.now() - fs.statSync(dir).mtimeMs > 10 * 60000
        )
            fs.rmSync(dir, { recursive: true, force: true });
    }
    const sweepExtractJobs = () => {
        const now = state.deps.now();
        for (const [id, job] of convertJobs) {
            if (now - job.lastAccess >= STALE_MS) {
                convertJobs.delete(id);
                void removeConvertJob(job).finally(notifyIdle);
            }
        }
        for (const [id, job] of state.jobs)
            if (
                job.uploading
                    ? now - job.uploadStarted >= 15 * 60000
                    : now - job.lastSeen >= EXTRACT_IDLE ||
                      now - job.created >= STALE_MS
            ) {
                job.deleted = true;
                state.jobs.delete(id);
                if (job.uploading) {
                    job.cancelUpload();
                    void job.uploadDone.then(() => removeJobDir(job.root));
                } else if (job.task || job.streams.size)
                    void stopJob(job).then(() => removeJobDir(job.root));
                else removeJobDir(job.root);
            }
    };
    let inFlight = 0;
    let activeRequests = 0;
    let idleUpdate = () => {};
    const server = http.createServer((req, res) => {
        const pathname = new URL(req.url, "http://local").pathname;
        const probe =
            req.method === "GET" &&
            (pathname === "/status" || pathname === "/extract/capabilities");
        inFlight++;
        if (!probe) activeRequests++;
        idleUpdate(!probe);
        let finished = false;
        res.once("close", () => {
            if (finished) return;
            finished = true;
            inFlight--;
            if (!probe) activeRequests--;
            idleUpdate(false);
        });
        handle(req, res, state).catch((err) => {
            if (!res.headersSent) {
                if (
                    new URL(req.url, "http://local").pathname.startsWith(
                        "/extract",
                    )
                )
                    extractError(res, 500, "internal");
                else reply(res, 500, { error: String(err.message ?? err) });
            } else res.destroy();
        });
    });
    server.startIdleExit = () => {
        let deadline = Date.now() + IDLE_EXIT_MS;
        let timer;
        let wasBusy = false;
        let expiredBusy = false;
        let resetOnIdle = false;
        const hasWork = () =>
            splitTasks.size > 0 ||
            sessions.size > 0 ||
            [...state.jobs.values()].some(activeJob) ||
            [...convertJobs.values()].some((job) =>
                job.state === "uploading" || job.state === "converting" ||
                (job.state === "ready" &&
                    state.deps.now() - job.lastAccess < CONVERT_READY_KEEP),
            );
        const isBusy = () => inFlight > 0 || hasWork();
        const update = (activity = false) => {
            const now = Date.now();
            const currentBusy = isBusy();
            if (activity) deadline = now + IDLE_EXIT_MS;
            if (activeRequests > 0 || hasWork()) resetOnIdle = true;
            if (wasBusy && !currentBusy && (expiredBusy || resetOnIdle))
                deadline = now + IDLE_EXIT_MS;
            if (!currentBusy) {
                expiredBusy = false;
                resetOnIdle = false;
            }
            wasBusy = currentBusy;
            clearTimeout(timer);
            if (currentBusy) {
                if (deadline <= now) {
                    expiredBusy = true;
                    timer = setTimeout(update, Math.min(IDLE_EXIT_MS, 5000));
                } else timer = setTimeout(update, Math.min(deadline - now, 2147483647));
            } else {
                timer = setTimeout(() => {
                    if (Date.now() < deadline) return update();
                    if (isBusy()) {
                        expiredBusy = true;
                        wasBusy = true;
                        timer = setTimeout(update, Math.min(IDLE_EXIT_MS, 5000));
                        return;
                    }
                    console.log(
                        `CloudGram helper: idle for ${IDLE_EXIT_MS / 60000} min, exiting.`,
                    );
                    server.close(() => {
                        for (const child of splitChildren) {
                            try { child.kill(); } catch { /* continue cleanup */ }
                        }
                        for (const token of sessions.keys()) {
                            try { closeSession(token); } catch { /* continue cleanup */ }
                        }
                        for (const job of jobs.values()) {
                            try { rm(job.dir); } catch { /* continue cleanup */ }
                        }
                        for (const job of state.jobs.values()) {
                            try { removeJobDir(job.root); } catch { /* continue cleanup */ }
                        }
                        process.exit(0);
                    });
                }, Math.min(2147483647, Math.max(0, deadline - now)));
            }
        };
        idleUpdate = update;
        idleObservers.add(update);
        server.once("close", () => {
            clearTimeout(timer);
            idleObservers.delete(update);
        });
        update();
    };
    server.requestTimeout = 0;
    server.sweepExtractJobs = sweepExtractJobs;
    const timer = setInterval(sweepExtractJobs, 60000);
    timer.unref();
    const cleanup = () => {
        clearInterval(timer);
        for (const job of convertJobs.values()) {
            job.deleted = true;
            for (const { stream, res } of job.streams) {
                stream.destroy();
                res.destroy();
            }
            if (job.child) killExtractor(job.child);
            try {
                rm(job.dir);
            } catch {
                /* continue cleanup */
            }
        }
        convertJobs.clear();
        for (const job of state.jobs.values()) {
            job.deleted = true;
            try { job.controller?.abort(new Error("aborted")); }
            catch { /* continue cleanup */ }
            try { if (job.child) state.deps.killExtractor(job.child); }
            catch { /* continue cleanup */ }
            for (const { stream, res } of job.streams) {
                try { stream.destroy(); } catch { /* continue cleanup */ }
                try { res.destroy(); } catch { /* continue cleanup */ }
            }
            try {
                removeJobDir(job.root);
            } catch {
                // Continue cleaning other jobs even if one directory is locked.
            }
        }
        state.jobs.clear();
    };
    server.on("close", cleanup);
    extractCleanups.add(cleanup);
    server.once("close", () => extractCleanups.delete(cleanup));
    server.cleanupExtractJobs = cleanup;
    try {
        await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(port, "127.0.0.1", resolve);
        });
    } catch (error) {
        cleanup();
        extractCleanups.delete(cleanup);
        throw error;
    }
    state.activePort = server.address().port;
    return server;
}

if (process.env.CLOUDGRAM_HELPER_NO_START !== "1") {
    startSessionSweep();
    sweep();
    const server = await startHelper();
    server.startIdleExit();
    console.log(`CloudGram helper dang chay tai 127.0.0.1:${PORT}`);
    console.log(
        `ffmpeg: ${has(FFMPEG) ? "co" : "CHUA CAI"}, ffprobe: ${
            has(FFPROBE) ? "co" : "CHUA CAI"
        }`,
    );
    console.log("Giu cua so nay mo trong luc tai len. Bam Ctrl+C de tat.");
    const bye = () => {
        server.cleanupExtractJobs();
        server.close();
        rm(ROOT);
        process.exit(0);
    };
    process.on("SIGINT", bye);
    process.on("SIGTERM", bye);
}
