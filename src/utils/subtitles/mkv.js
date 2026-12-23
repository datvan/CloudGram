const decoder = new TextDecoder();
const CLUSTER = 0x1f43b675;
const MAX_DATA = 16 * 1024 * 1024;

class MatroskaError extends Error {}

function abort(signal) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

class Reader {
    constructor(read, size, signal) {
        this.read = read;
        this.size = size;
        this.signal = signal;
        this.cache = new Map();
    }
    async bytes(start, length) {
        if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(length) ||
            start < 0 ||
            length < 0 ||
            start + length > this.size ||
            length > MAX_DATA
        )
            throw new MatroskaError("Invalid or truncated Matroska element");
        const out = new Uint8Array(length);
        let pos = start;
        while (pos < start + length) {
            abort(this.signal);
            const base = Math.floor(pos / 4096) * 4096;
            let block = this.cache.get(base);
            if (!block) {
                const end = Math.min(base + 4096, this.size);
                block = await this.read(base, end);
                abort(this.signal);
                if (
                    !(block instanceof Uint8Array) ||
                    block.length !== end - base
                )
                    throw new Error("Truncated file");
                if (this.cache.size >= 32)
                    this.cache.delete(this.cache.keys().next().value);
                this.cache.set(base, block);
            }
            const count = Math.min(
                block.length - (pos - base),
                start + length - pos,
            );
            out.set(
                block.subarray(pos - base, pos - base + count),
                pos - start,
            );
            pos += count;
        }
        return out;
    }
    async element(pos, limit = this.size) {
        if (pos >= limit) throw new MatroskaError("Truncated element");
        const first = (await this.bytes(pos, 1))[0];
        let mask = 128,
            n = 1;
        while (n <= 4 && !(first & mask)) {
            mask >>= 1;
            n++;
        }
        if (n > 4 || pos + n >= limit)
            throw new MatroskaError("Invalid element id");
        const idBytes = await this.bytes(pos, n);
        let id = 0;
        for (const b of idBytes) id = id * 256 + b;
        const s = (await this.bytes(pos + n, 1))[0];
        mask = 128;
        let m = 1;
        while (m <= 8 && !(s & mask)) {
            mask >>= 1;
            m++;
        }
        if (m > 8 || pos + n + m > limit)
            throw new MatroskaError("Invalid element size");
        const sb = await this.bytes(pos + n, m);
        let value = s & (mask - 1),
            unknown = value === mask - 1;
        for (let i = 1; i < m; i++) {
            value = value * 256 + sb[i];
            unknown &&= sb[i] === 255;
        }
        const start = pos + n + m;
        const end = unknown ? limit : start + value;
        if (!Number.isSafeInteger(end) || end > limit || end < start)
            throw new MatroskaError("Truncated element");
        return { id, start, end, unknown, pos };
    }
    async uint(el) {
        const b = await this.bytes(el.start, el.end - el.start);
        if (!b.length || b.length > 8)
            throw new MatroskaError("Invalid integer");
        let v = 0;
        for (const x of b) v = v * 256 + x;
        if (!Number.isSafeInteger(v))
            throw new MatroskaError("Integer too large");
        return v;
    }
    async text(el) {
        return decoder.decode(await this.bytes(el.start, el.end - el.start));
    }
    async children(el, fn) {
        let p = el.start;
        while (p < el.end) {
            const child = await this.element(p, el.end);
            await fn(child);
            if (child.unknown || child.end <= p)
                throw new MatroskaError("Invalid child size");
            p = child.end;
        }
    }
}

const formats = {
    "S_TEXT/UTF8": "srt",
    "S_TEXT/ASS": "ass",
    "S_TEXT/SSA": "ass",
    "S_TEXT/WEBVTT": "vtt",
    "S_HDMV/PGS": "pgs",
    S_VOBSUB: "vobsub",
};

export async function openMkv(read, size) {
    if (typeof read !== "function" || !Number.isSafeInteger(size) || size < 8)
        throw new Error("Invalid file");
    const r = new Reader(read, size);
    const ebml = await r.element(0);
    if (ebml.id !== 0x1a45dfa3 || ebml.unknown)
        throw new Error("Not a Matroska file");
    let p = ebml.end,
        segment;
    while (p < size) {
        const e = await r.element(p);
        if (e.id === 0x18538067) {
            segment = e;
            break;
        }
        if (e.unknown || e.end <= p) throw new Error("Invalid file");
        p = e.end;
    }
    if (!segment) throw new Error("Missing segment");
    let scale = 1000000,
        duration = 0,
        firstCluster = null;
    const tracks = [],
        details = new Map(),
        cues = [],
        sought = new Map(),
        parsed = new Set();
    async function parse(el) {
        if (parsed.has(el.pos)) return;
        parsed.add(el.pos);
        if (el.id === 0x114d9b74) {
            await r.children(el, async (seek) => {
                if (seek.id !== 0x4dbb) return;
                let id, offset;
                await r.children(seek, async (c) => {
                    if (c.id === 0x53ab) id = await r.uint(c);
                    if (c.id === 0x53ac) offset = await r.uint(c);
                });
                if (id != null && offset != null)
                    sought.set(id, segment.start + offset);
            });
        } else if (el.id === 0x1549a966) {
            await r.children(el, async (c) => {
                if (c.id === 0x2ad7b1) scale = await r.uint(c);
                if (c.id === 0x4489) {
                    const b = await r.bytes(c.start, c.end - c.start);
                    if (b.length === 4 || b.length === 8) {
                        const v = new DataView(
                            b.buffer,
                            b.byteOffset,
                            b.byteLength,
                        );
                        duration =
                            b.length === 4 ? v.getFloat32(0) : v.getFloat64(0);
                    }
                }
            });
        } else if (el.id === 0x1654ae6b) {
            await r.children(el, async (entry) => {
                if (entry.id !== 0xae) return;
                let id,
                    type,
                    codec = "",
                    language = "eng",
                    bcp,
                    name = "",
                    forced = false,
                    encodings = [];
                try {
                    await r.children(entry, async (c) => {
                        if (c.id === 0xd7) id = await r.uint(c);
                        else if (c.id === 0x83) type = await r.uint(c);
                        else if (c.id === 0x86) codec = await r.text(c);
                        else if (c.id === 0x22b59c) language = await r.text(c);
                        else if (c.id === 0x22b59d) bcp = await r.text(c);
                        else if (c.id === 0x536e) name = await r.text(c);
                        else if (c.id === 0x55aa)
                            forced = (await r.uint(c)) !== 0;
                        else if (c.id === 0x6d80)
                            await r.children(c, async (encoding) => {
                                if (encoding.id !== 0x6240) return;
                                let order = 0,
                                    scope = 1,
                                    kind = 0,
                                    algorithm,
                                    settings = new Uint8Array();
                                await r.children(encoding, async (item) => {
                                    if (item.id === 0x5031)
                                        order = await r.uint(item);
                                    else if (item.id === 0x5032)
                                        scope = await r.uint(item);
                                    else if (item.id === 0x5033)
                                        kind = await r.uint(item);
                                    else if (item.id === 0x5034)
                                        await r.children(item, async (comp) => {
                                            if (comp.id === 0x4254)
                                                algorithm = await r.uint(comp);
                                            if (comp.id === 0x4255)
                                                settings = await r.bytes(
                                                    comp.start,
                                                    comp.end - comp.start,
                                                );
                                        });
                                });
                                if (scope & 1)
                                    encodings.push({
                                        order,
                                        kind,
                                        algorithm: algorithm ?? 0,
                                        settings,
                                    });
                            });
                    });
                } catch (error) {
                    if (error instanceof MatroskaError) return;
                    throw error;
                }
                if (type !== 17 || id == null) return;
                encodings.sort((a, b) => b.order - a.order);
                const format = formats[codec] ?? "other";
                const supported =
                    ["srt", "ass", "vtt"].includes(format) &&
                    encodings.every(
                        (e) =>
                            e.kind === 0 &&
                            (e.algorithm === 0 || e.algorithm === 3),
                    );
                tracks.push({
                    id,
                    lang: (bcp ?? language) === "und" ? null : bcp ?? language,
                    name,
                    forced,
                    format,
                    supported,
                });
                details.set(id, encodings);
            });
        } else if (el.id === 0x1c53bb6b) {
            await r.children(el, async (point) => {
                if (point.id !== 0xbb) return;
                let time,
                    positions = [];
                await r.children(point, async (c) => {
                    if (c.id === 0xb3) time = await r.uint(c);
                    if (c.id === 0xb7)
                        await r.children(c, async (x) => {
                            if (x.id === 0xf1) positions.push(await r.uint(x));
                        });
                });
                if (time != null)
                    for (const offset of positions)
                        if (segment.start + offset < segment.end)
                            cues.push({ time, pos: segment.start + offset });
            });
        }
    }
    p = segment.start;
    while (p < segment.end) {
        const el = await r.element(p, segment.end);
        if (el.id === CLUSTER) {
            firstCluster = p;
            break;
        }
        await parse(el);
        if (el.unknown || el.end <= p) throw new Error("Invalid segment");
        p = el.end;
    }
    for (const id of [0x1549a966, 0x1654ae6b, 0x1c53bb6b]) {
        const pos = sought.get(id);
        if (pos != null) {
            if (pos < segment.start || pos >= segment.end)
                throw new Error("Invalid seek");
            const el = await r.element(pos, segment.end);
            if (el.id !== id) throw new Error("Invalid seek target");
            await parse(el);
        }
    }
    cues.sort((a, b) => a.time - b.time || a.pos - b.pos);
    if (firstCluster == null || !parsed.size)
        throw new Error("Missing clusters");
    async function load(
        trackId,
        fromSec,
        toSec,
        { signal, onCue, lookback = 10 } = {},
    ) {
        abort(signal);
        if (
            !details.has(trackId) ||
            !Number.isFinite(fromSec) ||
            !Number.isFinite(toSec) ||
            toSec <= fromSec
        )
            return [];
        const reader = new Reader(read, size, signal);
        const begin = Math.max(0, fromSec - lookback);
        let start = firstCluster;
        if (cues.length) {
            for (const cue of cues) {
                if ((cue.time * scale) / 1e9 > begin) break;
                start = cue.pos;
            }
        } else if (duration > 0 && begin > 0) {
            // shortcut: assumes roughly constant bitrate; files without Cues are rare
            const estimate = Math.floor(
                segment.start +
                    (segment.end - segment.start) *
                        Math.min(1, begin / ((duration * scale) / 1e9)),
            );
            let end = estimate;
            for (
                let step = 65536;
                end > firstCluster && step <= MAX_DATA;
                step *= 2
            ) {
                const begin = Math.max(firstCluster, estimate - step);
                const b = await reader.bytes(
                    begin,
                    Math.min(end - begin + 3, segment.end - begin),
                );
                let found = -1;
                for (let i = 0; i < end - begin && i + 3 < b.length; i++)
                    if (
                        b[i] === 0x1f &&
                        b[i + 1] === 0x43 &&
                        b[i + 2] === 0xb6 &&
                        b[i + 3] === 0x75
                    )
                        found = begin + i;
                if (found >= 0) {
                    start = found;
                    break;
                }
                end = begin;
            }
        }
        const result = [],
            pending = [];
        async function block(el, time, blockDuration) {
            const head = await reader.bytes(
                el.start,
                Math.min(12, el.end - el.start),
            );
            if (!head.length) throw new Error("Invalid block");
            let mask = 128,
                n = 1;
            while (n <= 8 && !(head[0] & mask)) {
                mask >>= 1;
                n++;
            }
            if (n > 8 || head.length < n + 3) throw new Error("Invalid block");
            let id = head[0] & (mask - 1);
            for (let i = 1; i < n; i++) id = id * 256 + head[i];
            if (id !== trackId || head[n + 2] & 6) return;
            let relative = head[n] * 256 + head[n + 1];
            if (relative >= 32768) relative -= 65536;
            const startTime = ((time + relative) * scale) / 1e9;
            if (startTime >= toSec) return;
            let bytes = await reader.bytes(
                el.start + n + 3,
                el.end - el.start - n - 3,
            );
            for (const enc of details.get(trackId)) {
                if (enc.kind !== 0) throw new Error("Unsupported encoding");
                if (enc.algorithm === 3) {
                    const joined = new Uint8Array(
                        enc.settings.length + bytes.length,
                    );
                    joined.set(enc.settings);
                    joined.set(bytes, enc.settings.length);
                    bytes = joined;
                } else if (enc.algorithm === 0) {
                    const stream = new Blob([bytes])
                        .stream()
                        .pipeThrough(
                            new globalThis.DecompressionStream("deflate"),
                        );
                    const chunks = [];
                    let total = 0;
                    for await (const chunk of stream) {
                        total += chunk.length;
                        if (total > MAX_DATA)
                            throw new Error("Decompressed subtitle too large");
                        chunks.push(chunk);
                    }
                    bytes = new Uint8Array(total);
                    let offset = 0;
                    for (const chunk of chunks) {
                        bytes.set(chunk, offset);
                        offset += chunk.length;
                    }
                } else throw new Error("Unsupported encoding");
            }
            const cue = {
                start: startTime,
                end:
                    blockDuration == null
                        ? null
                        : startTime + (blockDuration * scale) / 1e9,
                raw: decoder.decode(bytes),
            };
            pending.push(cue);
            // A block with a duration is complete now. Show it without waiting
            // for the rest of a potentially large seek window to be read.
            if (cue.end != null && cue.start < toSec && cue.end > fromSec)
                onCue?.(cue);
        }
        let p = start;
        while (p < segment.end) {
            abort(signal);
            const cluster = await reader.element(p, segment.end);
            if (cluster.id !== CLUSTER) {
                if (cluster.unknown || cluster.end <= p) break;
                p = cluster.end;
                continue;
            }
            let q = cluster.start,
                time = 0,
                stop = false;
            while (q < cluster.end) {
                const el = await reader.element(q, cluster.end);
                if (
                    cluster.unknown &&
                    (el.id === CLUSTER || el.id === 0x1c53bb6b)
                )
                    break;
                if (el.id === 0xe7) {
                    time = await reader.uint(el);
                    if ((time * scale) / 1e9 >= toSec) {
                        stop = true;
                        break;
                    }
                } else if (el.id === 0xa3) await block(el, time, null);
                else if (el.id === 0xa0) {
                    let data, d;
                    await reader.children(el, async (c) => {
                        if (c.id === 0xa1) data = c;
                        else if (c.id === 0x9b) d = await reader.uint(c);
                    });
                    if (data) await block(data, time, d);
                }
                if (el.unknown || el.end <= q)
                    throw new Error("Invalid cluster");
                q = el.end;
            }
            if (stop) break;
            p = cluster.unknown ? q : cluster.end;
            if (p <= cluster.pos) throw new Error("Invalid cluster");
        }
        pending.sort((a, b) => a.start - b.start);
        for (let i = 0; i < pending.length; i++) {
            const cue = pending[i];
            if (cue.end == null)
                cue.end = Math.min(
                    cue.start + 5,
                    pending[i + 1]?.start ?? Infinity,
                );
            if (cue.start < toSec && cue.end > fromSec) result.push(cue);
        }
        return result;
    }
    return { tracks, load, supportsFastSeek: true };
}
