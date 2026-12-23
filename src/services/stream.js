/**
 * Video streaming, page half (the service worker half is public/sw.js).
 *
 * The player asks for byte ranges; the service worker passes each one here,
 * and the parts it covers are fetched from Telegram (1 MB each, the size
 * upload.getFile is happiest with) and handed back. Parts are kept for a
 * while, so seeking back or watching again does not fetch them twice, and the
 * next ones are fetched ahead of the player, the way YouTube keeps a buffer.
 * Parts the player waits for go before parts fetched ahead.
 */
import { getClient, isOnline, onClientChange } from "./telegram";
import { locate } from "../utils/downloadFile";
import { encryptedRange, filePart } from "../utils/transfer";
import { messagesOf } from "../utils/splitPlan";
import { typeOf } from "../utils/thumbnails";
import { STREAM_GUARD } from "../config/security";
import { nextStreamQueue } from "./streamSchedule";

const MB = 1024 * 1024;
const PART = MB;
// parts in each answer; the player asks again for what follows
const ANSWER_PARTS = 2;
// how far ahead of the player parts are fetched, in seconds of video, and
// the bounds of that in parts when the bitrate is known or not
const AHEAD_SECONDS = 40;
const AHEAD_MIN = 6;
const AHEAD_MAX = 48;
// requests to Telegram at once for streaming
const AT_ONCE = 4;
// parts kept in memory across every video
const KEEP_BYTES = 256 * MB;

/** fileId -> Promise of { location, dcId, size, type } */
const files = new Map();
/** fileId -> the name it was opened under, for its type */
const names = new Map();
/** fileId -> the messages of a file sent in slices (uploadFile.js) */
const slices = new Map();
const records = new Map();
/** fileId -> bytes a second, once the player knows the duration */
const bitrates = new Map();
/** `${fileId}:${index}` -> { promise, size, task }, oldest use first */
const parts = new Map();
let held = 0;

const urgent = [];
const subtitle = [];
const ahead = [];
// storyboard frames: only when nothing the player wants is waiting, one at a
// time, so a slot is always free for the player
const idle = [];
let active = 0;
let idleActive = 0;
let subtitleActive = 0;

/** Telegram requests running and waiting, for the external player's status */
export const streamQueue = () => ({
    active,
    waiting: urgent.length + ahead.length,
});

/** Can a video be streamed in this tab (the service worker controls it)? */
export const canStream = () =>
    typeof navigator !== "undefined" &&
    Boolean(navigator.serviceWorker?.controller);

// why streaming is off, shown under the old player so it can be reported
let offReason = "đang khởi động";
export const streamOffReason = () => offReason;

/** The URL a <video> plays `record` from. */
export function streamUrl(record, { quiet = false } = {}) {
    records.set(record.file_id, record);
    names.set(record.file_id, record.name);
    if (record.parts?.length > 1)
        slices.set(record.file_id, messagesOf(record));
    const url = `/stream/${record.file_id}/${encodeURIComponent(record.name)}`;
    // quiet: only the bytes asked for, nothing fetched ahead (storyboards)
    return quiet ? `${url}?quiet` : url;
}

/** Tell how many bytes a second the video takes, to size the read-ahead. */
export function setBitrate(fileId, bytesPerSecond) {
    if (bytesPerSecond > 0) bitrates.set(fileId, bytesPerSecond);
}

function pump() {
    while (active < AT_ONCE) {
        const name = nextStreamQueue({
            urgent: urgent.length,
            subtitle: subtitle.length,
            ahead: ahead.length,
            idle: idle.length,
            active,
            subtitleActive,
            idleActive,
            limit: AT_ONCE,
        });
        if (!name) return;
        const task = { urgent, subtitle, ahead, idle }[name].shift();
        task.queued = false;
        active += 1;
        if (name === "idle") idleActive += 1;
        if (name === "subtitle") subtitleActive += 1;
        task.job()
            .then(task.resolve, task.reject)
            .finally(() => {
                active -= 1;
                if (name === "idle") idleActive -= 1;
                if (name === "subtitle") subtitleActive -= 1;
                pump();
            });
    }
}

function enqueue(job, now, queue = now ? urgent : ahead) {
    const task = { job, queued: true };
    task.promise = new Promise((resolve, reject) => {
        task.resolve = resolve;
        task.reject = reject;
    });
    queue.push(task);
    pump();
    return task;
}

function info(fileId, fresh = false) {
    if (fresh || !files.has(fileId)) {
        const loading = (async () => {
            const ids = slices.get(fileId) ?? [fileId];
            const messages = await getClient().getMessages("me", { ids });
            const found = messages.map((m) => m?.media && locate(m.media));
            if (found.length !== ids.length || found.some((f) => !f))
                throw Object.assign(new Error("missing"), { missing: true });
            const [file] = found;
            const type =
                file.mimeType && file.mimeType !== "application/octet-stream"
                    ? file.mimeType
                    : typeOf({ name: names.get(fileId) ?? "" }) ||
                      "application/octet-stream";
            const record = records.get(fileId);
            if (ids.length === 1)
                return {
                    ...file,
                    cipherSize: file.size,
                    size: record?.enc?.size ?? file.size,
                    enc: record?.enc,
                    type,
                };
            // every slice but the last is whole MiB, so a part never
            // straddles two of them
            let start = 0;
            const pieces = found.map((f, i) => {
                const enc = record?.parts?.[i]?.enc;
                const size = enc?.size ?? f.size;
                const piece = { ...f, cipherSize: f.size, start, size, enc };
                start += size;
                return piece;
            });
            return { ...file, size: start, type, pieces };
        })();
        files.set(fileId, loading);
        loading.catch(() => {
            if (files.get(fileId) === loading) files.delete(fileId);
        });
    }
    return files.get(fileId);
}

// a file reference Telegram hands out expires after a while; a fresh copy
// of the message carries a new one
const referenceExpired = (error) =>
    /^FILE_REFERENCE_/.test(error?.errorMessage ?? "");

// the slice holding part `index` and the part's place in it
function slicePart(file, index) {
    if (!file.pieces) return [file, index];
    const at = index * PART;
    const piece = file.pieces.find(
        (p) => at >= p.start && at < p.start + p.size,
    );
    return [piece, (at - piece.start) / PART];
}

async function fetchPart(fileId, index) {
    const file = await info(fileId);
    const read = async (current) => {
        if (!current.enc && !current.pieces?.some((p) => p.enc))
            return filePart(getClient(), ...slicePart(current, index), PART);
        const start = index * PART;
        const end = Math.min(current.size, start + PART);
        const out = new Uint8Array(end - start);
        for (const piece of current.pieces ?? [{ ...current, start: 0 }]) {
            const from = Math.max(start, piece.start);
            const to = Math.min(end, piece.start + piece.size);
            if (to <= from) continue;
            if (piece.enc) {
                out.set(
                    await encryptedRange(
                        getClient(),
                        piece,
                        piece.enc,
                        from - piece.start,
                        to - piece.start - 1,
                    ),
                    from - start,
                );
            } else {
                const a = from - piece.start;
                const b = to - piece.start;
                for (
                    let block = Math.floor(a / PART);
                    block <= Math.floor((b - 1) / PART);
                    block += 1
                ) {
                    const bytes = await filePart(
                        getClient(),
                        piece,
                        block,
                        PART,
                    );
                    const begin = Math.max(a, block * PART);
                    const finish = Math.min(b, block * PART + bytes.length);
                    if (finish <= begin) throw new Error("File truncated");
                    out.set(
                        bytes.subarray(
                            begin - block * PART,
                            finish - block * PART,
                        ),
                        piece.start + begin - start,
                    );
                }
            }
        }
        return out;
    };
    try {
        return await read(file);
    } catch (error) {
        if (!referenceExpired(error)) throw error;
        const fresh = await info(fileId, true);
        return read(fresh);
    }
}

function trim() {
    for (const [key, entry] of parts) {
        if (held <= KEEP_BYTES) return;
        if (!entry.size) continue;
        parts.delete(key);
        held -= entry.size;
    }
}

function part(fileId, index, now, forSubtitle = false) {
    const key = `${fileId}:${index}`;
    const known = parts.get(key);
    if (known) {
        // most recently used goes last, so trim() drops it last
        parts.delete(key);
        parts.set(key, known);
        // Promote queued read-ahead or subtitle work when needed sooner.
        if (known.task.queued && (forSubtitle || now)) {
            const destination = forSubtitle ? subtitle : urgent;
            const candidates = forSubtitle ? [ahead] : [ahead, subtitle];
            const queue = candidates.find((candidate) =>
                candidate.includes(known.task),
            );
            if (queue) {
                queue.splice(queue.indexOf(known.task), 1);
                destination.push(known.task);
                pump();
            }
        }
        return known.promise;
    }
    const entry = { size: 0 };
    entry.task = enqueue(
        () => fetchPart(fileId, index),
        now,
        forSubtitle ? subtitle : now ? urgent : ahead,
    );
    entry.task.fileId = fileId;
    entry.task.index = index;
    entry.promise = entry.task.promise.then(
        (bytes) => {
            if (parts.get(key) === entry) {
                entry.size = bytes.length;
                held += bytes.length;
                trim();
            }
            return bytes;
        },
        (error) => {
            if (parts.get(key) === entry) parts.delete(key);
            throw error;
        },
    );
    parts.set(key, entry);
    return entry.promise;
}

/** fileIds whose fetching failed, so the player can tell a lost connection
 * from a format it cannot play */
const failed = new Set();

/** Did fetching this video fail since it was opened? */
export const streamFailed = (fileId) => failed.has(fileId);

/** The player closed: nothing more is fetched ahead for any video. */
export function stopReadAhead() {
    for (const task of ahead.splice(0)) {
        parts.delete(`${task.fileId}:${task.index}`);
        task.reject(new Error("dropped"));
    }
}

/** Fetch the parts after `last` ahead of the player, dropping stale ones. */
function readAhead(fileId, file, last) {
    const rate = bitrates.get(fileId);
    const wanted = rate
        ? Math.ceil((rate * AHEAD_SECONDS) / PART)
        : AHEAD_MIN * 2;
    const count = Math.min(AHEAD_MAX, Math.max(AHEAD_MIN, wanted));
    const end = Math.min(Math.ceil(file.size / PART) - 1, last + count);
    // the player moved elsewhere: what was queued for the old spot can wait
    // forever, so it goes
    for (let i = ahead.length - 1; i >= 0; i -= 1) {
        const task = ahead[i];
        // another video's parts, or this one's for a spot left behind
        if (task.fileId === fileId && task.index > last && task.index <= end)
            continue;
        ahead.splice(i, 1);
        parts.delete(`${task.fileId}:${task.index}`);
        task.reject(new Error("dropped"));
    }
    for (let index = last + 1; index <= end; index += 1)
        part(fileId, index, false).catch(() => {});
}

async function subtitlePart(fileId, index) {
    for (;;) {
        try {
            return await part(fileId, index, false, true);
        } catch (error) {
            if (error.message !== "dropped") throw error;
        }
    }
}

/** The answer to one range the service worker passed on. */
async function answer({ fileId, start, end, quiet, isolated, forSubtitle }) {
    if (!isOnline()) return { error: "offline" };
    let file;
    try {
        file = await info(fileId);
    } catch (error) {
        console.log(error);
        if (!isolated) failed.add(fileId);
        return { error: error.missing ? "missing" : "failed" };
    }
    const { size } = file;
    if (start >= size || (end != null && end < start))
        return { error: "range", size };
    const first = Math.floor(start / PART);
    const stop = Math.min(
        size - 1,
        end ?? Infinity,
        (first + (quiet ? 1 : ANSWER_PARTS)) * PART - 1,
    );
    const last = Math.floor(stop / PART);
    let chunks;
    try {
        const wanted = [];
        for (let index = first; index <= last; index += 1)
            wanted.push(
                forSubtitle
                    ? subtitlePart(fileId, index)
                    : quiet && !parts.has(`${fileId}:${index}`)
                    ? // Storyboard frames are not kept, to leave room for playback.
                      enqueue(() => fetchPart(fileId, index), false, idle)
                          .promise
                    : part(fileId, index, true),
            );
        if (!quiet && !isolated && !forSubtitle) readAhead(fileId, file, last);
        chunks = await Promise.all(wanted);
    } catch (error) {
        console.log(error);
        if (!quiet && !isolated) failed.add(fileId);
        return { error: "failed" };
    }
    const out = new Uint8Array(stop - start + 1);
    let filled = 0;
    chunks.forEach((chunk, i) => {
        const at = (first + i) * PART;
        const from = Math.max(0, start - at);
        const to = Math.min(chunk.length, stop - at + 1);
        if (to > from) {
            out.set(chunk.subarray(from, to), filled);
            filled += to - from;
        }
    });
    const bytes = filled === out.length ? out : out.slice(0, filled);
    if (!isolated) failed.delete(fileId);
    return { start, size, type: file.type, bytes: bytes.buffer };
}

/**
 * Bytes `start`..`end` of a video (at most two parts), read for a program
 * other than the player in this page: { start, size, type, bytes }.
 */
export async function readRange(
    record,
    start,
    end,
    { isolated = false, forSubtitle = false } = {},
) {
    streamUrl(record, { quiet: true });
    const result = await answer({
        fileId: record.file_id,
        start,
        end,
        isolated: isolated || forSubtitle,
        forSubtitle,
    });
    if (result.error) throw new Error(result.error);
    return result;
}

/** Start answering the service worker; called once at start-up. */
export function startStreaming() {
    const sw = navigator.serviceWorker;
    if (!sw) {
        // a private window, or the browser turned service workers off
        offReason = "trình duyệt không cho dùng service worker";
        return;
    }
    sw.addEventListener("message", (event) => {
        if (event.data?.type !== "cloudgram-stream") return;
        const port = event.ports[0];
        answer(event.data)
            .catch((error) => {
                console.log(error);
                return { error: "failed" };
            })
            .then((reply) =>
                port.postMessage(reply, reply.bytes ? [reply.bytes] : []),
            );
    });
    sw.register(`/sw.js?streamGuard=${STREAM_GUARD ? "1" : "0"}`).then(
        async (registration) => {
            await sw.ready;
            if (sw.controller) return;
            // a hard reload (Ctrl+F5) leaves the page uncontrolled: ask the
            // worker to take it over anyway
            offReason = "service worker chưa nhận trang này";
            (registration.active ?? sw.controller)?.postMessage({
                type: "cloudgram-claim",
            });
        },
        (error) => {
            console.log("Video streaming is off:", error);
            offReason = `không đăng ký được service worker (${
                error?.message || error
            })`;
        },
    );
}

// another account's message ids mean other files
onClientChange((client) => {
    if (client) return;
    files.clear();
    names.clear();
    slices.clear();
    records.clear();
    bitrates.clear();
    failed.clear();
    parts.clear();
    held = 0;
});
