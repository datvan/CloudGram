import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { Buffer } from "node:buffer";
import { openMkv } from "./mkv.js";

const join = (...parts) => Buffer.concat(parts.map((p) => Buffer.from(p)));
function id(n) {
    const a = [];
    while (n) {
        a.unshift(n & 255);
        n = Math.floor(n / 256);
    }
    return Buffer.from(a);
}
function elt(n, data) {
    data = Buffer.from(data);
    let width = 1;
    while (data.length >= 2 ** (7 * width) - 1) width++;
    let value = data.length + 2 ** (7 * width);
    const size = Buffer.alloc(width);
    for (let i = width - 1; i >= 0; i--) {
        size[i] = value % 256;
        value = Math.floor(value / 256);
    }
    return join(id(n), size, data);
}
const number = (n, v) => elt(n, id(v || 0).length ? id(v) : [0]);
const text = (n, v) => elt(n, Buffer.from(v));
const cluster = (time, payload) =>
    elt(
        0x1f43b675,
        join(number(0xe7, time), elt(0xa3, join([0x81, 0, 0, 0], payload))),
    );
function fixture(algorithm, settings, payload) {
    const enc = elt(
        0x6d80,
        elt(
            0x6240,
            elt(0x5034, join(number(0x4254, algorithm), elt(0x4255, settings))),
        ),
    );
    const tracks = elt(
        0x1654ae6b,
        elt(
            0xae,
            join(
                number(0xd7, 1),
                number(0x83, 17),
                text(0x86, "S_TEXT/UTF8"),
                enc,
            ),
        ),
    );
    const first = cluster(0, payload);
    const padding = elt(0xec, Buffer.alloc(200000));
    const late = cluster(20000, payload);
    // SeekHead and cue offsets are fixed-width so their encoded lengths do not change.
    const fixed = (n, v) =>
        elt(n, [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
    function seek(offset) {
        return elt(
            0x114d9b74,
            elt(
                0x4dbb,
                join(elt(0x53ab, id(0x1c53bb6b)), fixed(0x53ac, offset)),
            ),
        );
    }
    const head = seek(0);
    const lateOffset =
        head.length + tracks.length + first.length + padding.length;
    const cues = elt(
        0x1c53bb6b,
        elt(
            0xbb,
            join(number(0xb3, 20000), elt(0xb7, fixed(0xf1, lateOffset))),
        ),
    );
    const segment = elt(
        0x18538067,
        join(
            seek(lateOffset + late.length),
            tracks,
            first,
            padding,
            late,
            cues,
        ),
    );
    return join(elt(0x1a45dfa3, []), segment);
}
function source(bytes) {
    let readBytes = 0;
    return {
        read: async (a, b) => {
            readBytes += b - a;
            return bytes.subarray(a, b);
        },
        count: () => readBytes,
    };
}

test("a malformed track does not hide valid subtitle tracks", async () => {
    const valid = elt(
        0xae,
        join(number(0xd7, 1), number(0x83, 17), text(0x86, "S_TEXT/UTF8")),
    );
    const broken = elt(
        0xae,
        join(number(0xd7, 2), number(0x83, 17), elt(0x55aa, [])),
    );
    const bytes = join(
        elt(0x1a45dfa3, []),
        elt(
            0x18538067,
            join(
                elt(0x1654ae6b, join(broken, valid)),
                cluster(0, Buffer.from("hello")),
            ),
        ),
    );
    const { tracks, load } = await openMkv(
        async (a, b) => bytes.subarray(a, b),
        bytes.length,
    );
    assert.deepEqual(
        tracks.map((t) => t.id),
        [1],
    );
    assert.equal((await load(1, 0, 2))[0].raw, "hello");
});

test("without cues scans farther back than 64 KiB", async () => {
    const duration = Buffer.alloc(8);
    duration.writeDoubleBE(100000);
    const info = elt(0x1549a966, elt(0x4489, duration));
    const tracks = elt(
        0x1654ae6b,
        elt(
            0xae,
            join(number(0xd7, 1), number(0x83, 17), text(0x86, "S_TEXT/UTF8")),
        ),
    );
    const padding = () => elt(0xec, Buffer.alloc(400000));
    const bytes = join(
        elt(0x1a45dfa3, []),
        elt(
            0x18538067,
            join(
                info,
                tracks,
                cluster(0, Buffer.from("early")),
                padding(),
                cluster(85000, Buffer.from("late")),
                padding(),
            ),
        ),
    );
    const reads = [];
    const read = async (start, end) => {
        reads.push(start);
        return new Uint8Array(bytes.subarray(start, end));
    };
    const container = await openMkv(read, bytes.length);
    reads.length = 0;
    const cues = await container.load(1, 85, 90);
    assert.equal(cues[0]?.raw, "late");
    assert.ok(Math.min(...reads) > 65536);
});

test("ffmpeg tracks and windowed subtitles", async () => {
    const bytes = await readFile(
        new URL("./fixtures/sample.mkv", import.meta.url),
    );
    assert.ok(bytes.length < 100000);
    const { read } = source(bytes);
    const mkv = await openMkv(read, bytes.length);
    assert.deepEqual(
        mkv.tracks.map(({ lang, name, format, supported }) => ({
            lang,
            name,
            format,
            supported,
        })),
        [
            { lang: "eng", name: "English", format: "srt", supported: true },
            { lang: "fra", name: "French", format: "ass", supported: true },
        ],
    );
    const progressive = [];
    assert.deepEqual(
        await mkv.load(mkv.tracks[0].id, 2, 2.5, {
            onCue: (cue) => progressive.push(cue.raw),
        }),
        [{ start: 1, end: 3, raw: "Hello" }],
    );
    assert.deepEqual(progressive, ["Hello"]);
    assert.deepEqual(await mkv.load(mkv.tracks[0].id, 4, 6), [
        { start: 5, end: 7, raw: "Later" },
    ]);
    assert.match((await mkv.load(mkv.tracks[1].id, 2, 3))[0].raw, /Bonjour/);
});

test("end cues allow small late reads with compressed and stripped headers", async () => {
    for (const [algorithm, settings, payload] of [
        [0, [], deflateSync(Buffer.from("compressed"))],
        [3, Buffer.from("prefix "), Buffer.from("suffix")],
    ]) {
        const bytes = fixture(algorithm, settings, payload);
        const input = source(bytes);
        const mkv = await openMkv(input.read, bytes.length);
        assert.deepEqual(await mkv.load(1, 29, 31), []);
        assert.deepEqual(await mkv.load(1, 20, 21), [
            {
                start: 20,
                end: 25,
                raw: algorithm === 0 ? "compressed" : "prefix suffix",
            },
        ]);
        assert.ok(input.count() < bytes.length / 2);
    }
});

test("a fast seek can be followed by lookback for an overlapping older cue", async () => {
    const tracks = elt(
        0x1654ae6b,
        elt(
            0xae,
            join(number(0xd7, 1), number(0x83, 17), text(0x86, "S_TEXT/UTF8")),
        ),
    );
    const first = elt(
        0x1f43b675,
        join(
            number(0xe7, 0),
            elt(
                0xa0,
                join(
                    elt(0xa1, join([0x81, 0, 0, 0], Buffer.from("long"))),
                    number(0x9b, 20000),
                ),
            ),
        ),
    );
    const next = cluster(10000, Buffer.from("recent"));
    const fixed = (n, v) =>
        elt(n, [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
    const seek = (offset) =>
        elt(
            0x114d9b74,
            elt(
                0x4dbb,
                join(elt(0x53ab, id(0x1c53bb6b)), fixed(0x53ac, offset)),
            ),
        );
    const head = seek(0);
    const nextOffset = head.length + tracks.length + first.length;
    const cues = elt(
        0x1c53bb6b,
        elt(
            0xbb,
            join(number(0xb3, 10000), elt(0xb7, fixed(0xf1, nextOffset))),
        ),
    );
    const bytes = join(
        elt(0x1a45dfa3, []),
        elt(
            0x18538067,
            join(seek(nextOffset + next.length), tracks, first, next, cues),
        ),
    );
    const mkv = await openMkv(source(bytes).read, bytes.length);
    const fast = await mkv.load(1, 12, 13, { lookback: 0 });
    const complete = await mkv.load(1, 12, 13);
    assert.deepEqual(
        fast.map((cue) => cue.raw),
        ["recent"],
    );
    assert.deepEqual(
        complete.map((cue) => cue.raw),
        ["long", "recent"],
    );
});

test("truncated input rejects and abort is observed between reads", async () => {
    await assert.rejects(openMkv(async () => new Uint8Array(), 100));
    const bytes = fixture(3, [], Buffer.from("text"));
    const mkv = await openMkv(source(bytes).read, bytes.length);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(mkv.load(1, 0, 1, { signal: controller.signal }), {
        name: "AbortError",
    });
});
