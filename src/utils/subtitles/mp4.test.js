import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { openMp4 } from "./mp4.js";

for (const fixture of ["end.mp4", "fast.mp4"]) {
    test(`lists and reads windowed subtitles: ${fixture}`, async () => {
        const bytes = await readFile(
            new URL(`./fixtures/${fixture}`, import.meta.url),
        );
        assert.ok(bytes.length < 100_000);
        const reads = [];
        const read = async (start, end) => {
            reads.push([start, end]);
            return bytes.subarray(start, end);
        };
        const { tracks, load } = await openMp4(read, bytes.length);
        assert.equal(tracks.length, 1);
        assert.deepEqual(
            {
                lang: tracks[0].lang,
                format: tracks[0].format,
                supported: tracks[0].supported,
                forced: tracks[0].forced,
            },
            { lang: "eng", format: "tx3g", supported: true, forced: false },
        );
        reads.length = 0;
        assert.deepEqual(await load(tracks[0].id, 1.5, 1.8), [
            { start: 1, end: 2, raw: "First line" },
        ]);
        assert.ok(
            reads.reduce((sum, [start, end]) => sum + end - start, 0) <
                bytes.length / 10,
        );
        assert.deepEqual(await load(tracks[0].id, 2, 8), []);
        assert.deepEqual(await load(tracks[0].id, 8, 10), [
            { start: 8, end: 9, raw: "Second line" },
        ]);
        const controller = new AbortController();
        controller.abort();
        await assert.rejects(
            load(tracks[0].id, 0, 10, { signal: controller.signal }),
            { name: "AbortError" },
        );
    });
}

test("rejects malformed and truncated files", async () => {
    for (const bytes of [
        new Uint8Array(8),
        Uint8Array.of(0, 0, 0, 4, 109, 111, 111, 118),
        Uint8Array.of(0, 0, 0, 1, 109, 111, 111, 118),
    ]) {
        await assert.rejects(
            openMp4(async (a, b) => bytes.subarray(a, b), bytes.length),
            Error,
        );
    }
});

function box(type, ...parts) {
    const data = Buffer.concat(parts);
    const header = Buffer.alloc(8);
    header.writeUInt32BE(data.length + 8);
    header.write(type, 4);
    return Buffer.concat([header, data]);
}
function ints(...values) {
    const bytes = Buffer.alloc(values.length * 4);
    values.forEach((n, i) => bytes.writeUInt32BE(n, i * 4));
    return bytes;
}
function syntheticTrack(id, sizes, offset, broken = false) {
    const tkhd = box("tkhd", ints(0, 0, 0, id));
    const mdhd = box("mdhd", ints(0, 0, 0, 1000, 0, 0));
    const hdlr = box("hdlr", ints(0, 0), Buffer.from("text"), Buffer.alloc(12));
    const stbl = box(
        "stbl",
        box("stsd", ints(0, 1), box("tx3g")),
        box("stts", ints(0, 1, sizes.length, 1000)),
        box("stsc", ints(0, 1, 1, sizes.length, 1)),
        box("stsz", ints(0, 0, sizes.length), ints(...sizes)),
        ...(broken ? [] : [box("stco", ints(0, 1, offset))]),
    );
    return box("trak", tkhd, box("mdia", mdhd, hdlr, box("minf", stbl)));
}
test("skips oversized samples and caps contiguous reads", async () => {
    const sizes = [1024 * 1024 + 1, ...Array(5).fill(1024 * 1024)];
    const data = Buffer.alloc(sizes.reduce((a, b) => a + b, 0));
    let at = 0;
    for (const size of sizes) {
        data[at + 1] = 1;
        data[at + 2] = 65;
        at += size;
    }
    const mdat = box("mdat", data);
    const moov = box(
        "moov",
        box("mvhd", ints(0, 0, 0, 1000)),
        syntheticTrack(1, sizes, 8),
    );
    const bytes = Buffer.concat([mdat, moov]);
    const reads = [];
    const file = await openMp4(async (a, b) => {
        reads.push([a, b]);
        return bytes.subarray(a, b);
    }, bytes.length);
    reads.length = 0;
    assert.equal((await file.load(1, 0, 10)).length, 5);
    assert.deepEqual(
        reads.map(([a, b]) => b - a),
        [4 * 1024 * 1024, 1024 * 1024],
    );
    assert.equal(reads[0][0], 8 + sizes[0]);
});
test("a malformed track does not hide a valid subtitle track", async () => {
    const data = Buffer.from([0, 1, 65]);
    const bytes = Buffer.concat([
        box("mdat", data),
        box(
            "moov",
            box("mvhd", ints(0, 0, 0, 1000)),
            syntheticTrack(2, [3], 8, true),
            syntheticTrack(1, [3], 8),
        ),
    ]);
    const file = await openMp4(
        async (a, b) => bytes.subarray(a, b),
        bytes.length,
    );
    assert.deepEqual(
        file.tracks.map((t) => t.id),
        [1],
    );
    assert.equal((await file.load(1, 0, 2))[0].raw, "A");
});

test("aborts after a read", async () => {
    const bytes = await readFile(
        new URL("./fixtures/end.mp4", import.meta.url),
    );
    const controller = new AbortController();
    let abortRead = false;
    const file = await openMp4(async (a, b) => {
        if (abortRead) controller.abort();
        return bytes.subarray(a, b);
    }, bytes.length);
    abortRead = true;
    await assert.rejects(
        file.load(file.tracks[0].id, 1, 2, { signal: controller.signal }),
        { name: "AbortError" },
    );
});
