const decoder = new TextDecoder();
const MAX_MOOV = 64 * 1024 * 1024;
const MAX_SAMPLES = 2_000_000;
const MAX_SAMPLE_BYTES = 1024 * 1024;
const MAX_READ_BYTES = 4 * 1024 * 1024;

function fail() {
    throw new Error("Invalid or truncated MP4");
}
function u32(b, p) {
    if (p < 0 || p + 4 > b.length) fail();
    return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(p);
}
function u64(b, p) {
    const n = u32(b, p) * 4294967296 + u32(b, p + 4);
    if (!Number.isSafeInteger(n)) fail();
    return n;
}
function str(b, p, n) {
    if (p < 0 || p + n > b.length) fail();
    return String.fromCharCode(...b.subarray(p, p + n));
}
function boxes(b, start = 0, end = b.length) {
    const result = [];
    while (start < end) {
        if (end - start < 8) fail();
        let size = u32(b, start),
            header = 8;
        const type = str(b, start + 4, 4);
        if (size === 1) {
            size = u64(b, start + 8);
            header = 16;
        } else if (size === 0) size = end - start;
        if (size < header || size > end - start) fail();
        result.push({ type, start: start + header, end: start + size });
        start += size;
    }
    return result;
}
function child(b, parent, type) {
    return boxes(b, parent.start, parent.end).find((x) => x.type === type);
}
function required(b, parent, type) {
    const x = child(b, parent, type);
    if (!x) fail();
    return x;
}
function table(b, box, width) {
    const count = u32(b, box.start + 4);
    if (
        count > MAX_SAMPLES ||
        count > Math.floor((box.end - box.start - 8) / width)
    )
        fail();
    return count;
}
function text(b) {
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff)
        return new TextDecoder("utf-16be").decode(b.subarray(2));
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe)
        return new TextDecoder("utf-16le").decode(b.subarray(2));
    return decoder.decode(b);
}
function abort(signal) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

export async function openMp4(read, size) {
    if (!Number.isSafeInteger(size) || size < 8) fail();
    async function get(start, end, signal) {
        abort(signal);
        if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start < 0 ||
            end < start ||
            end > size
        )
            fail();
        const data = await read(start, end);
        abort(signal);
        if (!(data instanceof Uint8Array) || data.length !== end - start)
            fail();
        return data;
    }
    let pos = 0,
        moov;
    while (pos < size) {
        if (size - pos < 8) fail();
        const head = await get(pos, pos + 8);
        let length = u32(head, 0),
            header = 8;
        const type = str(head, 4, 4);
        if (length === 1) {
            if (size - pos < 16) fail();
            length = u64(await get(pos + 8, pos + 16), 0);
            header = 16;
        } else if (length === 0) length = size - pos;
        if (length < header || length > size - pos) fail();
        if (type === "moof") return { tracks: [], load: async () => [] };
        if (type === "moov") {
            if (moov || length > MAX_MOOV) fail();
            moov = await get(pos + header, pos + length);
        }
        pos += length;
    }
    if (!moov) fail();
    const root = { start: 0, end: moov.length };
    if (child(moov, root, "mvex")) return { tracks: [], load: async () => [] };
    const mvhd = required(moov, root, "mvhd");
    const movieScale = u32(
        moov,
        mvhd.start + (moov[mvhd.start] === 1 ? 20 : 12),
    );
    if (!movieScale) fail();
    const traks = boxes(moov).filter((x) => x.type === "trak");
    const chapters = new Set();
    for (const trak of traks) {
        let tref;
        try {
            tref = child(moov, trak, "tref");
            if (tref)
                for (const ref of boxes(moov, tref.start, tref.end))
                    if (ref.type === "chap") {
                        if ((ref.end - ref.start) % 4) continue;
                        for (let p = ref.start; p < ref.end; p += 4)
                            chapters.add(u32(moov, p));
                    }
        } catch {
            continue;
        }
    }
    const tracks = [],
        indexes = new Map();
    for (const trak of traks) {
        try {
            const tkhd = required(moov, trak, "tkhd");
            const id = u32(
                moov,
                tkhd.start + (moov[tkhd.start] === 1 ? 20 : 12),
            );
            if (chapters.has(id)) continue;
            const mdia = required(moov, trak, "mdia");
            const hdlr = required(moov, mdia, "hdlr");
            const handler = str(moov, hdlr.start + 8, 4);
            if (!["text", "sbtl", "subt", "clcp"].includes(handler)) continue;
            const mdhd = required(moov, mdia, "mdhd");
            const v1 = moov[mdhd.start] === 1;
            const scale = u32(moov, mdhd.start + (v1 ? 20 : 12));
            if (!scale) fail();
            const lp = mdhd.start + (v1 ? 32 : 20);
            if (lp + 2 > mdhd.end) fail();
            const packed = moov[lp] * 256 + moov[lp + 1];
            let lang = String.fromCharCode(
                ((packed >> 10) & 31) + 96,
                ((packed >> 5) & 31) + 96,
                (packed & 31) + 96,
            );
            const elng = child(moov, mdia, "elng");
            if (elng)
                lang = decoder
                    .decode(moov.subarray(elng.start + 4, elng.end))
                    .replace(/\0.*$/, "");
            if (!lang || lang === "und" || !/^[a-zA-Z]/.test(lang)) lang = null;
            const stbl = required(moov, required(moov, mdia, "minf"), "stbl");
            const stsd = required(moov, stbl, "stsd");
            if (u32(moov, stsd.start + 4) < 1) fail();
            const entries = boxes(moov, stsd.start + 8, stsd.end);
            if (!entries.length) fail();
            const format =
                entries[0].type === "tx3g"
                    ? "tx3g"
                    : entries[0].type === "wvtt"
                    ? "vtt"
                    : "other";
            const name =
                decoder
                    .decode(moov.subarray(hdlr.start + 24, hdlr.end))
                    .replace(/\0.*$/, "") ||
                lang ||
                `Track ${id}`;
            const track = {
                id,
                lang,
                name,
                forced: false,
                format,
                supported: format !== "other",
            };
            if (!track.supported) {
                tracks.push(track);
                continue;
            }
            const stts = required(moov, stbl, "stts"),
                stsc = required(moov, stbl, "stsc");
            const stsz = child(moov, stbl, "stsz"),
                stz2 = child(moov, stbl, "stz2");
            const offsets =
                child(moov, stbl, "stco") || child(moov, stbl, "co64");
            if ((!stsz && !stz2) || !offsets) fail();
            const count = u32(moov, (stsz || stz2).start + 8);
            if (count > MAX_SAMPLES) fail();
            const sizes = new Uint32Array(count);
            if (stsz) {
                const fixed = u32(moov, stsz.start + 4);
                if (fixed) sizes.fill(fixed);
                else {
                    if (count > Math.floor((stsz.end - stsz.start - 12) / 4))
                        fail();
                    for (let i = 0; i < count; i++)
                        sizes[i] = u32(moov, stsz.start + 12 + i * 4);
                }
            } else {
                const bits = moov[stz2.start + 7];
                if (
                    ![4, 8, 16].includes(bits) ||
                    Math.ceil((count * bits) / 8) > stz2.end - stz2.start - 12
                )
                    fail();
                for (let i = 0; i < count; i++) {
                    const p = stz2.start + 12 + Math.floor((i * bits) / 8);
                    sizes[i] =
                        bits === 4
                            ? i % 2
                                ? moov[p] & 15
                                : moov[p] >> 4
                            : bits === 8
                            ? moov[p]
                            : moov[p] * 256 + moov[p + 1];
                }
            }
            let shift = 0;
            const edts = child(moov, trak, "edts"),
                elst = edts && child(moov, edts, "elst");
            if (elst) {
                const version = moov[elst.start],
                    width = version === 1 ? 20 : 12,
                    n = table(moov, elst, width);
                let empty = 0;
                for (let i = 0; i < n; i++) {
                    const p = elst.start + 8 + i * width;
                    const duration =
                        version === 1 ? u64(moov, p) : u32(moov, p);
                    const media =
                        version === 1
                            ? u32(moov, p + 8) === 0xffffffff &&
                              u32(moov, p + 12) === 0xffffffff
                                ? -1
                                : u64(moov, p + 8)
                            : new DataView(
                                  moov.buffer,
                                  moov.byteOffset + p + 4,
                                  4,
                              ).getInt32(0);
                    if (media === -1) empty += duration / movieScale;
                    else {
                        shift = empty - media / scale;
                        break;
                    }
                }
            }
            const times = new Float64Array(count + 1);
            let sample = 0,
                time = 0;
            const nt = table(moov, stts, 8);
            for (let i = 0; i < nt; i++) {
                const p = stts.start + 8 + i * 8,
                    n = u32(moov, p),
                    delta = u32(moov, p + 4);
                if (n > count - sample) fail();
                for (let j = 0; j < n; j++) {
                    times[sample++] = time / scale + shift;
                    time += delta;
                }
            }
            if (sample !== count) fail();
            times[count] = time / scale + shift;
            const nc = table(moov, offsets, offsets.type === "co64" ? 8 : 4),
                ns = table(moov, stsc, 12);
            const chunks = [];
            for (let i = 0; i < ns; i++) {
                const p = stsc.start + 8 + i * 12;
                const first = u32(moov, p),
                    per = u32(moov, p + 4),
                    desc = u32(moov, p + 8);
                if (
                    !first ||
                    !per ||
                    desc !== 1 ||
                    (i === 0 && first !== 1) ||
                    (i && first <= chunks[i - 1].first)
                )
                    fail();
                chunks.push({ first, per });
            }
            const locations = new Float64Array(count);
            sample = 0;
            let rule = 0;
            for (let i = 0; i < nc; i++) {
                while (rule + 1 < ns && chunks[rule + 1].first <= i + 1) rule++;
                if (!ns) fail();
                let offset =
                    offsets.type === "co64"
                        ? u64(moov, offsets.start + 8 + i * 8)
                        : u32(moov, offsets.start + 8 + i * 4);
                for (let j = 0; j < chunks[rule].per; j++) {
                    if (sample >= count || offset + sizes[sample] > size)
                        fail();
                    locations[sample] = offset;
                    offset += sizes[sample++];
                }
            }
            if (sample !== count) fail();
            indexes.set(id, { sizes, times, locations, format });
            tracks.push(track);
        } catch {
            // A broken track does not invalidate the surrounding movie.
        }
    }
    async function load(trackId, fromSec, toSec, { signal } = {}) {
        abort(signal);
        const index = indexes.get(trackId);
        if (!index || !(fromSec < toSec)) return [];
        const { sizes, times, locations, format } = index;
        let lo = 0,
            hi = sizes.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (times[mid + 1] <= fromSec) lo = mid + 1;
            else hi = mid;
        }
        const selected = [];
        for (let i = lo; i < sizes.length && times[i] < toSec; i++)
            if (
                sizes[i] &&
                sizes[i] <= MAX_SAMPLE_BYTES &&
                times[i + 1] > fromSec &&
                times[i + 1] > times[i]
            )
                selected.push(i);
        const cues = [];
        for (let j = 0; j < selected.length; ) {
            const first = j;
            let end = locations[selected[j]] + sizes[selected[j]];
            j++;
            while (
                j < selected.length &&
                locations[selected[j]] === end &&
                end + sizes[selected[j]] - locations[selected[first]] <=
                    MAX_READ_BYTES
            ) {
                end += sizes[selected[j]];
                j++;
            }
            const start = locations[selected[first]],
                data = await get(start, end, signal);
            for (let k = first; k < j; k++) {
                const i = selected[k],
                    sample = data.subarray(
                        locations[i] - start,
                        locations[i] - start + sizes[i],
                    );
                let raw = "";
                if (format === "tx3g") {
                    if (sample.length < 2) fail();
                    const n = sample[0] * 256 + sample[1];
                    if (n > sample.length - 2) fail();
                    raw = text(sample.subarray(2, 2 + n));
                } else
                    for (const box of boxes(sample))
                        if (box.type === "vttc")
                            for (const part of boxes(
                                sample,
                                box.start,
                                box.end,
                            ))
                                if (part.type === "payl")
                                    raw += text(
                                        sample.subarray(part.start, part.end),
                                    );
                if (raw) cues.push({ start: times[i], end: times[i + 1], raw });
            }
        }
        return cues;
    }
    return { tracks, load };
}
